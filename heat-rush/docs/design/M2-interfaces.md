# M2 Stufe 1: Schnittstellen wie gebaut

Rohnotizen der beiden Arbeitspakete (Englisch). Maßgeblich ist der Code.

## Protokoll, Sitzung, Client-Core, Server-Anpassung

WIRE FORMAT: section 1 of docs/design/M2.md is implemented byte for byte; no deviation in layout. Everything below is the exact exported surface.

@heatrush/protocol (constants.ts)
- PROTOCOL_VERSION = 2, MAX_CLIENT_MESSAGE_BYTES = 1030, MAX_EVENTS_PER_MESSAGE = 32, WEAPON_SLOTS = 4, VIEW_DELAY_UNITS_PER_TICK = 16, MAX_HEAT = 5, ENTITY_PITCH_MAX = 127, ACTION_OK = 0, LOOK_SLOT_MASK = 0x07, LOOK_POLICE_BIT = 0x80. SNAPSHOT_RATE stays 20.
- Const object plus same-named type: Faction { Crew: 0, Police: 1 }, InputDevice { MouseKeyboard: 1, Touch: 2, Gamepad: 3 }, PlayerStatus { Alive: 0, Dead: 1, Stunned: 2, Surrendering: 3, Surrendered: 4, Cuffed: 5, Jailed: 6 }, ActionKind { Respawn: 1 }, ActionError { Unsupported: 1, InvalidState: 2, TooEarly: 3 }, EventType { Shot: 1, HitConfirm: 2, Damage: 3, Died: 4, Arrested: 5, Stunned: 6 }, HitZone { Head: 1, Torso: 2, Legs: 3 }, ShotImpact { None: 0, World: 1, Character: 2 }, ArrestKind { Surrender: 1, Taser: 2 }, KickReason (unchanged). type ActionCode = 0 | ActionError.
- Bit masks: Button { Jump: 1, Sprint: 2, Fire: 4, Aim: 8, Reload: 16, Interact: 32, Surrender: 64, Handbrake: 128 } with BUTTON_MASK = 0xff; SelfFlag { Protected: 1, Reloading: 2 } with SELF_FLAG_MASK; EntityFlag { Grounded: 1, Aiming: 2 } with ENTITY_FLAG_MASK; StateFlag unchanged.
- Guards: isFaction, isInputDevice, isPlayerStatus, isActionKind, isActionCode, isHitZone, isShotImpact, isArrestKind, isKickReason, isValidLook(look: number): boolean.
- Helpers: packEntityPitch(pitch: number): number (int16 -> int8, clamps), unpackEntityPitch(value: number): number, packLook(slot: number, faction: Faction): number (throws RangeError unless slot is an integer 0..3), unpackLook(look: number): { slot: number; faction: Faction }.

@heatrush/protocol (messages.ts)
- ClientOp { Hello: 0x01, Input: 0x02, Action: 0x03 }, ServerOp { Welcome: 0x81, Snapshot: 0x82, PlayerInfo: 0x83, Kick: 0x84, Events: 0x85, ActionResult: 0x86 }. INPUT_MESSAGE_BYTES = 21, ACTION_MESSAGE_BYTES = 12.
- ClientMessage = HelloMessage { type: 'hello'; protocolVersion; device: InputDevice; ticket } | InputMessage { type: 'input'; tick; ackTick; viewDelay; moveX; moveZ; yaw; pitch; buttons; slot; target } | ActionMessage { type: 'action'; requestId; kind: ActionKind; a; b }.
- ServerMessage = WelcomeMessage (+ faction: Faction, resumed: boolean) | SnapshotMessage { type: 'snapshot'; tick; lead; self: SelfState; entities: PlayerEntity[] } | PlayerInfoMessage { id; faction; name } | KickMessage | EventsMessage { type: 'events'; tick; events: ServerEvent[] } | ActionResultMessage { type: 'actionResult'; requestId; code: ActionCode }.
- SelfState { state: CharacterState; health; status: PlayerStatus; statusTicks; heat; slot; ammo; reserve; burst; flags }. PlayerEntity { id; x; y; z; yaw; pitch; flags; status: PlayerStatus; look }. BREAKING: the old SnapshotEntity type is gone (use PlayerEntity) and SnapshotMessage.state moved to SnapshotMessage.self.state.
- ServerEvent = ShotEvent | HitConfirmEvent | DamageEvent | DiedEvent | ArrestedEvent | StunnedEvent. The discriminant is the numeric wire value: write { type: EventType.Shot, shooter, weapon, ox, oy, oz, ex, ey, ez, impact } and switch on event.type with case EventType.Shot. HitConfirmEvent.lethal and WelcomeMessage.resumed are booleans (wire 0/1, any other byte is a ProtocolError).
- encodeClientMessage / decodeClientMessage / encodeServerMessage / decodeServerMessage keep their names. New: peekHelloVersion(bytes: Uint8Array): number | null.
- Decoder rules worth knowing: ActionResult.code must be 0 or a value in ActionError, so every new error code must be added to ActionError first. PlayerEntity.look must have bits 3..6 zero and slot bits < 4. SelfState.heat <= 5, slot < 4. Events count 0..32 (an empty packet is accepted; encode throws ProtocolError above 32). NOT range-checked: ShotEvent.weapon (WeaponId lives in packages/sim, which protocol cannot import), entity ids, Action a/b, health.
- Encoders do not validate field ranges (as before). The game-server test FakeConnection decodes every server message with the strict decoder, so an invalid server value fails the test there.
- codec.ts: the strict UTF-8 decoder now uses ignoreBOM: true, so a leading BOM stays in the string instead of vanishing. This makes decode-then-encode byte-identical, which both fuzz tests now assert.

@heatrush/session
- TICKET_SIDES = ['crew', 'police'], type TicketSide, DEFAULT_TICKET_SIDE = 'crew', isTicketSide(value: unknown). TicketClaims.side: TicketSide is required; IssueOptions.side?: TicketSide (undefined means crew, any other invalid value throws). verifyTicket returns bad_claims for a missing or unknown side. TICKET_VERSION is still 1.

apps/api
- /api/token and /api/dev-login accept optional body field side ('crew' | 'police', JSON schema enum, anything else 400). Response shapes are unchanged; the side is only in the ticket.

apps/game-server (still one Shard class, not restructured)
- PlayerView gained: faction: Faction, device: InputDevice, buttons, slot, target, viewDelay (default 48 until the first input applies), rejectedActions. buttons/slot/target/viewDelay are taken over in the tick the input applies, not on receipt. On ticks without input, buttons follow substituteInput (kept for MAX_INPUT_REPEATS ticks, then 0) and target becomes 0 after that; slot and viewDelay keep their last value.
- SimInput.buttons now carries the full 16-bit mask (the sim only reads Jump and Sprint; a test proves the other bits do not change movement).
- Every well-formed Action is answered with ActionResult code ActionError.Unsupported and counted in rejectedActions; actions consume the same per-connection token bucket as inputs. New ViolationKind 'action_before_hello'.
- SelfState sent: health 100, status Alive, slot = player.slot (the slot from the last applied input, not a constant 0), everything else 0. PlayerEntity: pitch = packEntityPitch(player.pitch), flags = EntityFlag.Grounded or 0 (StateFlag.JumpHeld is deliberately not passed through, it has the same value as EntityFlag.Aiming), status Alive, look = packLook(player.slot, player.faction). Welcome.resumed is always false. No Events are sent. Snapshots stay at 20/s.
- Test helpers: Harness.join(uid, name?, { side?: TicketSide; device?: InputDevice }), Harness.input(conn, fields) accepts viewDelay/slot/target (defaults 48/0/0), new Harness.action(conn, fields?) returning the requestId, FakeConnection.actionResults() and .events().

@heatrush/client-core
- GameClientOptions gained device?: InputDevice (default MouseKeyboard), onEvent?: (event: ServerEvent, tick: number) => void, onActionResult?: (requestId: number, code: ActionCode) => void.
- InputSample is now { moveX; moveZ; yaw; pitch; buttons; slot; target } with slot and target REQUIRED.
- GameClient getters: faction: Faction | null, resumed: boolean, self: Readonly<SelfState> | null (null until the first snapshot). getPlayerInfo(id): { name; faction } | undefined (getName still works). sendAction(kind: ActionKind, a = 0, b = 0): number | null, requestIds run 1..65535 then wrap to 1.
- RemoteEntity is now { id; x; y; z; yaw; pitch; flags; status; look }: pitch is in protocol int16 units (already unpacked and interpolated), flags are EntityFlag bits, look is the raw byte (use unpackLook).
- SnapshotInterpolator.renderTick(nowMs): number | null is the tick sample() actually shows (clamped to the buffered range). Exported VIEW_DELAY_UNKNOWN = 48.
- Prediction: while self.status is not Alive the client steps with { moveX: 0, moveZ: 0, yaw: same, buttons: 0 } but still sends the real input. When the Alive/not-Alive state flips, the open ticks are re-predicted from the snapshot; that is not counted in stats.corrections.

tools/redteam: RawClient.sendHello(ticket, protocolVersion?, device?), sendInput accepts the new fields, new sendAction(fields?) returning the requestId, actionResults(), events(). malformedSamples() now has 31 entries.

ADDITIONS BEYOND M2.md (no wire change), with reasons
1. peekHelloVersion plus one branch in Shard.onMessage: a not-yet-authenticated connection whose Hello cannot be decoded but carries a different version number gets Kick BadVersion instead of ProtocolError, and no 'malformed' violation. Reason: this very change (v1 to v2) moves the ticket by one byte, so without it every stale v1 tab would be told 'protocol error' instead of 'reload'. It relies on opcode 0x01 and the u16 version staying at the same offset in all future versions.
2. ShotImpact and ArrestKind enums for the values M2.md lists inline.
3. ActionError codes InvalidState and TooEarly are my choice; M2.md only says 'error code from ActionError'.
4. sendAction returns null when the client is not in 'playing' (the task said it returns the requestId).

## packages/sim und packages/content

All seven parts of M2-B are implemented and exported from packages/sim/src/index.ts and packages/content/src/index.ts.

== @heatrush/content ==
- type Side = 'crew' | 'police'; SIDES: readonly Side[]; isSide(value: unknown): value is Side.
- SpawnPoint is now { position, yaw, side: Side }. LevelDef.spawns holds all spawns, crew first, then police; each side needs at least one.
- GRAYBOX_LEVEL: indices 0-7 are the unchanged crew spawns, 8-11 are police at x 28.5/31.5, y 0.05, z -28.5/-31.5, yaw 57344 (facing the centre, about 42 m away, free line of sight).
- i18n: type Locale = 'de' | 'en'; LOCALES; DEFAULT_LOCALE = 'en'; type TextKey (keyof de.json); type TextParams; TEXT_KEYS; isLocale; isTextKey; resolveLocale(tag: unknown): Locale ('de-AT' -> 'de', anything unknown -> 'en'); formatText(template, params?); translate(locale: Locale, key: TextKey, params?: TextParams): string; sideNameKey(side: Side): TextKey.
- translate replaces {name} placeholders in a single pass, leaves missing ones visible, and returns the key itself for an unknown key. The result is plain text; the client must insert it as text, never as HTML.
- Keys in both files: side.crew, side.police, status.alive/dead/stunned/surrendering/surrendered/cuffed/jailed, weapon.pistol/smg/shotgun/rifle/taser, zone.head/torso/legs.
- package.json also exports ./i18n/de.json and ./i18n/en.json.

== @heatrush/sim ==
- interface Vec3 { readonly x; readonly y; readonly z } (vec.ts). A CharacterState can be passed wherever feet: Vec3 is expected. This is a different type from the tuple Vec3 in @heatrush/content.
- SimWorld.raycast(ox, oy, oz, dx, dy, dz, maxDistance): RayHit | null, RayHit = { distance, nx, ny, nz }.
- SimWorld.castSphere(ox, oy, oz, dx, dy, dz, radius, maxDistance): SphereHit | null, SphereHit = { distance }.
- SimWorld.spawnStateFor(side: Side, n: number): CharacterState and spawnYawFor(side: Side, n: number): number. n wraps over that side's spawns; an unknown side throws. spawnState(index) / spawnYaw(index) behave as before over all 12 spawns.
- SimWorld.invalidQueries: number (should stay 0, like rejectedMoves).
- SimWorld.create now throws if a level has no spawn for one of the sides.
- camera.ts: CAMERA = { pivotHeight: 1.6, distance: 2.2, aimDistance: 1.2, shoulder: 0.5, radius: 0.2 }; viewDirection(yaw, pitch): Vec3; cameraPosition(world: SimWorld, feet: Vec3, yaw, pitch, aiming: boolean): Vec3.
- weapons.ts: WeaponId (const object Pistol 1, Smg 2, Shotgun 3, Rifle 4, Taser 5, plus the type); isWeaponId; interface WeaponDef; WEAPONS: Record<WeaponId, WeaponDef> (deep-frozen); LOADOUTS = { crew: [1, 2, 3], police: [1, 5, 4] }; MAX_WEAPON_SLOTS = 4; MAX_WEAPON_RANGE = 250; MAX_BURST = 255; weaponInSlot(side: Side, slot: number): WeaponDef | undefined.
- recoilOffset(weapon: WeaponDef, burst): { yaw, pitch }; nextBurst(weapon: WeaponDef, burst, ticksSinceShot, fired): number; spreadAngle(weapon: WeaponDef, burst): number; damageAt(weapon: WeaponDef, zone: HitZone, distance): number. All four take a WeaponDef, not an id: call them with WEAPONS[id].
- hitbox.ts: HitZone (const object Head 1, Torso 2, Legs 3, plus the type); isHitZone; HIT_ZONE_NAME_KEYS; HITBOXES (three HitboxDef: legs y 0-0.85, torso 0.85-1.5, head 1.5-1.8); MUZZLE = { height: 1.4, right: 0.25, forward: 0.45 }; CHEST_HEIGHT = 1.3; HEAD_HEIGHT = 1.65; rayVsCharacter(origin: Vec3, dir: Vec3, feet: Vec3, yaw, maxDistance): { zone: HitZone; distance } | null; muzzlePosition(feet, yaw); chestPosition(feet); headPosition(feet).
- aim.ts: MAX_DEVIATION_ANGLE = 8192; applyAngles(yaw, pitch, dYaw, dPitch): { yaw, pitch } (yaw wraps to 0..65535, pitch clamps at +-PITCH_LIMIT, integers); deviate(dir: Vec3, angleUnits, roll01, turn01): Vec3 (unit vector, uniform over the cone's disc, accepts a non-unit dir).

== Behaviour the next packages must know ==
- raycast and castSphere normalise the direction themselves, and maxDistance is in metres. A line-of-sight check from a to b is raycast(a.x, a.y, a.z, b.x - a.x, b.y - a.y, b.z - a.z, |b - a|) === null; two identical points give null (free).
- An origin inside or exactly on geometry hits at distance 0 with the normal set to minus the direction.
- maxDistance <= 0 returns null. Invalid values (NaN, infinite origin, zero-length direction, bad radius) never throw: they return a hit at distance 0 (fail closed) and increment invalidQueries.
- Shot direction as in design 3.4: a = applyAngles(input.yaw, input.pitch, recoil.yaw, recoil.pitch) with recoil = recoilOffset(weapon, burst), then viewDirection(a.yaw, a.pitch); the final shot is deviate(muzzleToAimPoint, spreadAngle(weapon, burst), r1, r2) with two secret numbers in [0, 1) from world.random.
- nextBurst: ticksSinceShot is the count before a shot in the current tick; the counter resets once ticksSinceShot >= recoilRecoveryTicks; calling it every tick or only at shots gives the same result.
- damageAt is per pellet, an integer, and 0 beyond range or for an invalid distance or zone.
- rayVsCharacter expects a unit dir (it does not normalise); the distance limit is inclusive; on an exact tie the lower-damage zone wins. Use HITBOXES to draw the figure so that what is seen is what is hit.

== Deviations from docs/design/M2.md ==
1. Spawns carry side ('crew' | 'police'), not faction as section 3.1 says. This follows the work-package instruction; the server maps Faction to Side.
2. castSphere checks for overlap at the start itself and then returns distance 0. Reason: Rapier's shape cast returned no hit at all for some directions when the sphere started inside geometry, so a camera could have travelled through a wall.
3. castSphere is only accurate to about 1-2 cm (measured: up to 1 cm into a surface, up to 2 cm early). That is Rapier's shape cast; results are still deterministic.
4. WeaponDef has one extra field, reserve (starting ammunition outside the magazine), and nameKey is typed TextKey rather than string.
5. Only pistol and SMG can build a burst. Shotgun, rifle and taser have recoilRecoveryTicks below fireIntervalTicks, so every shot of theirs starts at burst 0 and the kick is only visible feedback. For pistol and SMG spreadPerShot is about 20 % of the per-shot recoil (Prompt 8.3).
6. The taser's display text is "Elektroschocker" / "Stun gun" and status.dead is "K. o." / "Knocked out". Reason: Prompt chapter 2 forbids real weapon brands and chapter 7 the youth-protection wording. The key stays weapon.taser.
7. Additions beyond the design: headPosition, weaponInSlot, isWeaponId, isHitZone, HIT_ZONE_NAME_KEYS, resolveLocale, formatText, sideNameKey, invalidQueries.
8. HitZone and isHitZone are now exported by both @heatrush/sim and @heatrush/protocol with identical values; a sim test compares them (and MAX_WEAPON_SLOTS against protocol's WEAPON_SLOTS) by name. Import each name from one package only.

== ESLint ==
no-restricted-properties now forbids Math.random in packages/sim/src/**, apps/game-server/src/** and apps/api/src/**, with a German message pointing to world.random and node:crypto. The existing trig restrictions for sim are unchanged. packages/sim/test/lint-rules.test.ts checks both through the ESLint API. Any new config block that sets no-restricted-properties for these paths must include NO_MATH_RANDOM, because ESLint does not merge the options.

## Stufe 2: Kern, Kampf, Verhaftung, Client

Rohnotizen der Arbeitspakete der Stufe 2 (Englisch), danach die Änderungen der Integration (M2-H).
Maßgeblich ist der Code.

### Kern: Welt, Systeme, Lebenszyklus, Reconnect

Imports from apps/game-server/src/index.ts, or the module path in brackets.

WORLD (world/world.ts): class World. Public: tick, level, sim: SimWorld, players: ReadonlyMap<number, Player> (includes figures whose connection dropped), systems (in tick order), random: RandomSource, telemetry, limits, now() (ms, telemetry only), emit(event: OutgoingEvent), system<T extends System>(name: string): T (throws if unknown), findSystem<T>(name): T | undefined, droppedEvents. Shard only: installSystems, advanceTick, addPlayer, removePlayer, drainEvents. Get the world in System.init(world).

PLAYER (world/player.ts): class Player.
- Identity: id, uid, name, instanceId, faction (Faction), side ('crew' | 'police'), spawnIndex, device.
- Movement: state, yaw, pitch (the figure; they do not change while frozen), frozen (core field; lifecycle sets it to status !== Alive).
- Input of the current tick: input: TickInput { moveX, moveZ, yaw, pitch, buttons, slot, target, viewDelay, ackTick, fresh }. fresh = true only for a real client input for exactly this tick. Getters buttons, slot, target, viewDelay read from input.
- Connection: connected, disconnectedAtTick.
- Net counters: lastAppliedTick, lateInputs, earlyInputs, rejectedActions, droppedActions, droppedEvents, rttMs.
- comp: PlayerComponents.

COMPONENT REGISTRATION: in your system file write `declare module '../world/player' { interface PlayerComponents { combat: CombatState } }`, then in onJoin(player, resumed) do `if (!resumed) player.comp.combat = {...}`. On resume the component stays as it is.

SYSTEM (systems/system.ts): interface System {
- readonly name: string
- readonly actions?: readonly ActionKind[]
- init?(world: World)
- onJoin?(player, resumed: boolean)
- onLeave?(player, reason: LeaveReason), where LeaveReason = 'kicked' | 'expired' | 'shutdown'
- onRespawn?(player)
- onAction?(player, action: ActionMessage): ActionCode | undefined (undefined is answered as Unsupported)
- tick?(tick: number)
- writeSelf?(player, out: SelfState)
- writeEntity?(viewer, target, out: PlayerEntity)
}
Register a new system by appending it in `createSystems()` in shard.ts. The current order is [new MovementSystem(), new LifecycleSystem(), new WantedSystem()]; add combat and arrest after wanted. Tests can add systems with ShardOptions.extraSystems.

EVENTS (net/events.ts): world.emit({ event: ServerEvent, to: EventRecipients }) with EventRecipients = { kind: 'player'; id } | { kind: 'witnesses'; of: readonly number[] } | { kind: 'faction'; faction: Faction } | { kind: 'all' }.
- Delivery happens at the end of the tick, after the snapshot; at most MAX_EVENTS_PER_CLIENT_TICK = 32 per client and tick.
- Events emitted between ticks (in onAction) go out with the next tick.
- A figure is never a witness of itself, so the shooter's own Shot event must be sent with kind 'player'.
- If a client's snapshot is skipped (ack pause or full send buffer), its events are skipped too.

OTHER SYSTEMS:
- Lifecycle: world.system<LifecycleSystem>('lifecycle'). Methods: statusOf, isAlive, isProtected, canTakeDamage, applyDamage(target, amount, source: Player | null): { applied, killed }, stun(target, ticks): boolean, setStatus(target, status, ticks = 0, reason: ArrestKind | 0 = 0): boolean, breakProtection(player), respawn(player).
  - Exports: canTransition(from, to), MAX_HEALTH, RESPAWN_WAIT_TICKS (1800), AUTO_RESPAWN_DELAY_TICKS (300), SPAWN_PROTECTION_TICKS (240), JAIL_TICKS[ArrestKind], COMBAT_MEMORY_TICKS.
  - LifeState = { health, status, statusTicks, protectedUntilTick, jailReason, autoRespawnTick, lastDamageFrom, lastDamageTick }.
  - lifecycle emits Died and Stunned itself, so combat must not emit them again.
  - Combat calls breakProtection on every shot.
- Wanted: world.system<WantedSystem>('wanted'). Methods: heatOf, shotRecently, raiseTo, setHeat, onShot(shooter, lethal: boolean) (call on every shot), onHit(shooter, victim) (call on every hit).

TRANSITIONS:
- Alive -> Dead, Stunned or Surrendering.
- Stunned -> Alive, Cuffed or Dead.
- Surrendering -> Surrendered or Dead.
- Surrendered -> Cuffed.
- Cuffed -> Jailed.
- Dead and Jailed leave only through respawn().
- Stunned and Jailed need ticks > 0.
- For Surrendering, Surrendered and Cuffed, lifecycle only counts statusTicks down; the arrest system acts when it reaches 0.

SNAPSHOT: for Dead, SelfState.statusTicks counts the ticks until the Respawn action is allowed; 0 means allowed now.

RANDOM (world/random.ts): RandomSource { next(): number in [0, 1); int(max): number }. Implementations: CryptoRandom (the default) and SeededRandom(seed). Set it with ShardOptions.random.

SHARD:
- ShardOptions.world was renamed to ShardOptions.sim (a SimWorld). New options: random and extraSystems.
- Shard exposes world, playerCount (figures in the world), connectedCount, and getPlayerByUid(uid): Player | undefined (a live object).
- New Limits: actionBucketCapacity = 10, actionBucketRefillPerTick = 5/30, reconnectHoldTicks = 1800.
- New telemetry: 'join' has resumed: boolean; new events 'disconnect', 'death', 'respawn', 'action_rejected', 'events_dropped'. Since the M2 review 'events_dropped' is { tick, clients, count }: at most one line per tick for the whole shard, written by SnapshotWriter.endTick() after all clients were served.
- /healthz returns { ok, players: connected, figures, tick }.

HARNESS (test/helpers.ts): createHarness(options?: Partial<ShardOptions>), with SeededRandom(0x5eed) by default, returns:
- shard, world (World), sim (SimWorld), telemetry, clock
- system<T>(name), player(uid): Player
- connect(), join(uid, name?, { side, device }), disconnect(conn)
- input(conn, fields), action(conn, fields), ticks(n, perTick?), dispose()

ANTICHEAT (@heatrush/anticheat, no dependencies):
- ShotRecord { tick, shooter: string (account uid), weapon, burst, yaw, pitch, previousAngles: ViewAngles[] (at most 8, oldest first), viewTick, reportedViewTick, ackTick (highest ack of the connection up to the shot's input frame), rttMs (server-measured, integer, 0 = no sample yet), ackRegressions (counter of the figure at the shot), zone (0 = no figure hit, else 1..3), distance (m, 0 = no impact), device }. ackTick, rttMs and ackRegressions were added after the M2 review.
- ShotSink { record(shot) }. MemoryShotSink(capacity = 100000) exposes shots, evicted and invalid. JsonLinesShotSink(write, maxPending = 10000) has record() and flush(); the server must call flush() outside the tick.
- Also exported: isValidShotRecord, toJsonLine, parseJsonLine, SHOT_RECORD_TYPE, SHOT_ANGLE_HISTORY.

### Kampf

apps/game-server/src/systems/combat.ts exports:
- class CombatSystem (name 'combat', no actions). Constructor: (options?: { shots?: ShotSink }). Public members:
  - setShotSink(sink)
  - weaponOf(player): WeaponDef
  - isReloading(player): boolean
  - refill(player): full ammo in every slot
  - readonly history: PoseHistory
  - viewTickBacktracks: number (all players; reported view tick more than 1 tick older than the server value, the M7 signal)
  - viewTickAhead: number (all players; more than 1 tick newer, happens to honest clients with jitter)
- Types: CombatState, SlotAmmo { ammo, reserve }, HitEffect.
- hitEffect(weapon, shooterFaction, targetFaction, targetHeat, targetShotRecently): 'none' | 'damage' | 'stun'
- Constants: VIEW_INTERPOLATION_TICKS = 3, VIEW_TOLERANCE_TICKS = 1, MAX_REWIND_TICKS = 12, DRAW_TICKS = 12, ANGLE_HISTORY = 8.

player.comp.combat (CombatState):
- slots: SlotAmmo[], indexed by loadout slot
- slot: validated, always inside the loadout
- cooldownTicks, reloadTicks, burst, ticksSinceShot
- fireHeld: true while Fire has been held since the last shot
- recentYaw, recentPitch, recentCount, recentNext: ring of the last 8 input angles
- shotsFired, viewTickBacktracks, viewTickAhead
- heatAtTickStart, shotRecentlyAtTickStart: wanted state before any shot of the current tick, used by the pass-through filter

Since the M2 review:
- The used view tick is clamp(reported, serverView - 1, serverView + 1), then limited to [tick - 12, tick].
- Police shots (aim ray and every pellet) skip crew bodies on which hitEffect(...) is 'none'. Same-side bodies still block.
- After a 'kicked' leave, combat carries slot, cooldown, reload, burst and last shot (absolute ticks) to the next figure of the account, not only ammo.
- TickInput.ackTick is the highest ack of the connection, clamped in Shard.handleInput. Player.ackRegressions counts frames whose ack fell behind Player.highestReportedAck (reset to 0 on attach).
- lifecycle keeps LifeState.jailReason from Cuffed on (setStatus(target, Cuffed, ticks, kind)).

Other systems should read this component only. Arrest gets taser stuns through lifecycle.stun, so status becomes Stunned and lifecycle emits the Stunned event.

apps/game-server/src/systems/history.ts exports:
- HISTORY_TICKS = 15, TELEPORT_DISTANCE = 2, interface Pose { x, y, z, yaw }
- class PoseHistory:
  - record(tick, id, feet, yaw, present)
  - forget(id)
  - sample(id, viewTick, out): boolean (fractional viewTick allowed)

Events:
- Shot: every pellet goes to the shooter (kind 'player'). Witnesses get one per shot: the first pellet that hit a body, else the first pellet. Witness Shots are emitted after all other events of the tick, so a full 32-event packet drops foreign tracers first.
- HitConfirm: only when damage or stun was applied, once per victim per shot. zone = best zone among that victim's pellets; lethal = killed.
- Damage: once per victim per shot. amount = HP actually removed (0 for a taser stun). fromYaw = yaw of the reversed flight direction of the first pellet that hit (Math.atan2, server only).
- Died and Stunned come from lifecycle.

Client conventions (verified: apps/client/src/aim-check.ts already matches):
- Input yaw/pitch is the mouse aim without the kick.
- Camera and aim ray use applyAngles(input, recoilOffset(weapon, burst)).
- The aim-ray skip is the projection of the pivot (feet + 1.6) onto the ray.
- muzzlePosition uses the figure yaw, which is the unkicked input yaw.
- SelfState.burst is the count after the last shot, so the displayed kick is recoilOffset(weapon, self.burst) and the crosshair spread is spreadAngle(weapon, self.burst).
- SelfState.slot and PlayerEntity.look carry the validated slot.
- Pressing Fire on an empty magazine with reserve starts a reload.
- A slot switch blocks firing for 12 ticks and never shortens a running cooldown.

ShotRecord: zone and distance refer to the same representative pellet as the witness Shot event. previousAngles are the 8 input angles of the ticks before the shot tick.

tools/redteam/src/combat.ts exports:
- types: CombatFrame, Point, Angles, AttackContext { frame, ackTick, aim }, CombatAttack { name, frame(ctx) }
- anglesTo(from, to)
- attacks: rapidFire(slot), holdFire(slot, aiming), slotOutsideLoadout(slot = 3), backtrack(viewDelay = 255), fakeLatency(extraTicks) (older ack in every frame), ackRegression(extraTicks) (older ack only in frame 0, the shot frame)
- sendAttackFrame(RawClient, attack, frame, aim)

Tests import it by relative path until index.ts re-exports it.

### Verhaftung

Module apps/game-server/src/systems/arrest.ts (not yet exported from src/index.ts; tests import it directly).
Exports:
- class ArrestSystem implements System, name 'arrest'. It has no actions and no writeSelf or writeEntity: status and statusTicks come from lifecycle.
- Constants: SURRENDER_HOLD_TICKS = 60, SURRENDER_SIGHT_RANGE = 30, AUTO_ARREST_TICKS = 450, CUFF_HOLD_TICKS = 60, CUFF_RANGE = 2, CUFFED_TICKS = 30.
- interface ArrestState { surrenderHeld; cuffTarget; cuffHeld; arrestKind: ArrestKind | 0; arrestedBy: number }, available as player.comp.arrest.
- Public method nearestOfficerInSight(suspect, range = 30): Player | null. It returns the nearest police officer who is connected, has status Alive and has a free raycast head to head.
Status flow:
- Alive (hold counted inside arrest) -> Surrendering -> Surrendered, the last two in the same tick.
- Surrendered or Stunned -> Cuffed (30 ticks, at the place of the arrest) -> Jailed (600 or 1350 ticks, teleported to a police spawn) -> lifecycle.respawn.
- Surrendering is never visible on the wire. A client shows the 2 s hold progress itself from its own key state; the server deliberately sends no feedback during the hold, otherwise tapping Surrender would reveal whether police are watching.
- Arrested { suspect, kind } goes to { kind: 'witnesses', of: [suspect.id] } in the tick the arrest starts, while the suspect still stands at the place of the arrest. The suspect does not get it; they see Cuffed and Jailed in their own snapshot.
- The 'transmitted to sender' check uses officer.known (the IDs the last sent snapshot carried). In M2 everyone is transmitted.
Client:
- Cuffing means holding Interact with input.target = suspect entity id for 2 s within 2 m.
- Surrendering means holding Surrender for 2 s; Fire must not be held.

### Client: Kampf-Anzeigen und Ereignisse

client-core: GameClient.update(nowMs, sampleInput: (tick: number) => InputSample). The tick is the server tick the input applies to (clientTick + 1), and skipped ticks are never sampled. New export EventQueue (events.ts): push(event, tick) as an arrow property, drain(): QueuedEvent[], clear(), size, dropped, capacity 256 (EVENT_QUEUE_CAPACITY). apps/client: combat-model.ts holds the pure logic: ShotPredictor, HoldTracker, surrenderHint, cuffTarget, hitMarkerKind, relativeYaw, DamageMarks, feedMessage, FeedLog, ACTION_ERROR_KEYS, actionErrorKey, downedScreen, ammoWarning, shotSegment, Shake. It also mirrors three public server values, DRAW_TICKS = 12 and SURRENDER_HOLD_TICKS = CUFF_HOLD_TICKS = 60; if the server changes them, only cosmetics drift. aim-check.ts provides traceAim. GameView gained readonly effects (CombatEffects) and CameraView.roll. HudFrame gained blocked. The DEV hook window.__heatrush gained getCombat(), aim(yaw, pitch), hold(action, down), selectSlot(slot) and respawn(), for headless tests only (removed from production builds). The client assumes Died, Arrested and Stunned for itself may never arrive, since a figure is never its own witness; the death and jail screen is driven only by self.status and self.statusTicks.

### Integration (M2-H)

- apps/game-server/src/index.ts now also exports systems/arrest, systems/combat and systems/history. tools/redteam/src/index.ts re-exports ./combat, so tests import the combat attacks from '@heatrush/redteam'.
- apps/game-server depends on @heatrush/anticheat (package.json and pnpm-lock.yaml importer entries added by hand, no pnpm install was run).
- GameServerOptions gained shots?: ServerShotSink (ShotSink & { flush?(): void }) and random?: RandomSource. startGameServer installs the sink with combat.setShotSink and calls flush() after every tick of the tick loop and on close(), never inside a tick. main.ts creates a JsonLinesShotSink that writes to stdout, or appends to the file named by the new optional config field shotLogFile (env SHOT_LOG).
- New TelemetryEvent types: { type: 'arrest'; tick; uid; playerId; by; kind } from ArrestSystem.arrest(), and { type: 'jail'; tick; uid; playerId; kind; ticks } for every server-side teleport into the cell (moveToJail, including a penalty restored at join).
- Combat: figures with status Surrendered or Cuffed have no body in the pose history any more (like Dead and Jailed): bullets pass through them (Prompt chapter 6, 'blockiert niemanden').
- Test adaptions for the registered combat and arrest systems: world.test.ts system list, three tests in shard.test.ts ('Snapshot Version 2'). The arrest flow tests in arrest.test.ts now shoot and taser through Fire inputs (the former TODO(HR) is resolved).
- docs/OFFEN.md lists every TODO(HR) placeholder.
