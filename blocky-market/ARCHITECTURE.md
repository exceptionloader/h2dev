# BLOCKY MARKET — Animal Tycoon · Architecture & Contracts

This file is the single source of truth for how the game fits together. Every module MUST follow
the names, IDs and APIs below. If you need something that is not here, keep it private to your own
file(s) or report it as an integration request — never silently rename a contract.

## 1. The game in one paragraph

Every player owns a **block-style supermarket** on one of 6 plots around a central hub. They buy
product crates in the **Shop**, the crates go to the **backroom inventory**, and they **stock shelves**
they placed with the **Build** menu. **Block-animal customers** (chickens, cows, foxes, unicorns,
dragons, …) walk in, take products from stocked shelves, queue at a **checkout**, and pay when served
(by the player at the register or by a hired **staff** animal). Customers roll a **rarity**, a
**size** and a **mutation** — rare/giant/golden customers pay far more. **Luck** (from admin buffs,
events, gamepasses and personal boosts) improves those rolls — this is the "ACTIVATING 2x LUCK"
fantasy from the reference video. Cash buys more shelves, expansions, staff and better products;
serving customers gives XP and levels that unlock new content. Everything — map, animals, props — is
built from blocks (Parts) at runtime. Admins get a big **Admin Panel** (14 tabs, server-wide or
all-servers buffs, global messages, countdowns, events, VFX, moderation, economy, codes, feedback,
revenue, perf).

Language of all in-game text: **English** (Roblox audience). Code comments: English.

## 2. Repository layout (Rojo 7)

```
blocky-market/
  default.project.json
  .luaurc                         nonstrict; type errors are errors
  tools/check.sh                  BM_TOOLS=<dir> tools/check.sh [paths]  (rojo + luau-lsp)
  tools/build.sh                  -> build/BlockyMarket.rbxl
  src/first/   -> ReplicatedFirst
      LoadingScreen.client.luau
  src/shared/  -> ReplicatedStorage.Shared   (ModuleScripts; folders become Folders)
      Net.luau
      Config/  GameConfig, World, Rarities, Traits, Animals, Products, Buildables, Staff,
               Buffs, Events, Monetization, Levels, Objectives, Admin, Sounds, Codes, Equipment
      Util/    Signal, Format, Grid, Luck, Maid, Table
      BlockModels/ init.luau (API) + Animals.luau + Props.luau + Blocks.luau
      UI/      Theme, Kit, Windows, Sound
  src/server/  -> ServerScriptService.Server
      Main.server.luau            bootstrap
      Registry.luau               shared table of services (filled by Main)
      Services/*.luau             one ModuleScript per service
      World/MapBuilder.luau       procedural block map (helper module, not a service)
  src/client/  -> StarterPlayer.StarterPlayerScripts.Client
      Main.client.luau            bootstrap
      Registry.luau               shared table of controllers (filled by Main)
      State.luau                  replicated player data mirror
      Controllers/*.luau          one ModuleScript per controller
```

Require paths (use exactly these styles):

```lua
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Shared = ReplicatedStorage:WaitForChild("Shared")
local Net = require(Shared:WaitForChild("Net"))
local GameConfig = require(Shared:WaitForChild("Config"):WaitForChild("GameConfig"))
-- server:
local Registry = require(script.Parent.Parent:WaitForChild("Registry"))   -- from Services/X.luau
-- client:
local Registry = require(script.Parent.Parent:WaitForChild("Registry"))   -- from Controllers/X.luau
local State = require(script.Parent.Parent:WaitForChild("State"))
```

## 3. Service / controller pattern

Server services and client controllers are ModuleScripts returning a table:

```lua
local MyService = { Name = "MyService", Priority = 50 }   -- lower Priority = Init/Start earlier
function MyService:Init() end    -- optional; runs for ALL modules first (do not yield long)
function MyService:Start() end   -- optional; runs after every Init (may spawn loops)
return MyService
```

`Main` requires every ModuleScript directly inside `Services/` (or `Controllers/`), stores it in
`Registry[module.Name]`, sorts by Priority, calls every `Init` (pcall + warn), then every `Start`
(each in `task.spawn`, pcall + warn). **Never require another service at module top level** — always
access it lazily through `Registry.OtherService` inside functions (prevents require cycles).

Server priorities: DataService 0, NotifyService 1, CrossServerService 2, AdminService 3 (ban check),
WorldService 5 (builds the map), MonetizationService 8, BuffService 10, EventService 11,
EconomyService 12, PlotService 20, ShopService 25, CustomerService 30, StaffService 35,
ObjectiveService 40, CodeService 45, FeedbackService 46, everything else 50.

Server `Main` also handles characters: `Players.CharacterAutoLoads = false` (set in project). After all
services started (map exists), it loads characters for players whose data is loaded
(`DataService.PlayerLoaded`) and respawns them `Players.RespawnTime` seconds after death. New
characters spawn at their plot (PlotService teleports on CharacterAdded) or the hub.

Client `Main` waits for `State.ready()` (initial data) before calling controller `Start`s.

## 4. Networking — `Shared/Net.luau`

```lua
Net.event(name: string): RemoteEvent            -- server creates in ReplicatedStorage.Remotes, client WaitForChild
Net.unreliable(name: string): UnreliableRemoteEvent
Net.func(name: string): RemoteFunction
-- server only:
Net.handle(name: string, handler: (player, ...any) -> any)  -- sets OnServerInvoke, pcall-wrapped,
      -- per-player rate limit (default 30 calls / 10 s per remote), returns handler result or
      -- {ok=false, msg="..."} on error/rate-limit. Handlers return {ok:boolean, msg:string?, data:any?}.
Net.on(name: string, handler: (player, ...any) -> ())       -- OnServerEvent, pcall-wrapped + rate limit
-- client only:
Net.call(name: string, ...): {ok:boolean, msg:string?, data:any?}   -- pcall InvokeServer; never errors
```

Canonical remotes (S→C events unless noted). Payload field names are part of the contract.

| Name | Kind | Payload |
|---|---|---|
| `DataChanged` | event S→C | `(key: string, value: any)` top-level data key replaced |
| `Notify` | event S→C | `{text, kind: "info"|"success"|"error"|"reward"|"rare", icon: string?, duration: number?}` |
| `Announce` | event S→C | `{mode: "banner"|"chat"|"both", text, authorName, authorId, color: Color3, seconds, scope: "server"|"all"}` |
| `Countdown` | event S→C | `{text, endsAt: number (workspace:GetServerTimeNow()), color: Color3?}`; `endsAt = 0` cancels |
| `BuffsChanged` | event S→C | `{ [buffKey] = {mult, endsAt, by, scope: "global"|"personal"|"pass"|"event"} }` — full effective list for that player |
| `EventChanged` | event S→C | `{id, endsAt, by}` or `nil` when no event |
| `CustomerPaid` | unreliable S→C (plot owner) | `{position: Vector3, amount, species, rarity, size, mutation, tip: number?}` |
| `RareCustomer` | event S→C (all) | `{userId, playerName, species, rarity, size, mutation, amount}` (rarity ≥ legendary OR mutation ≥ rainbow OR size = mega) |
| `LevelUp` | event S→C | `{level, reward: number}` |
| `VFX` | event S→C | `{effect: string, position: Vector3?, userId: number?, color: Color3?, duration: number?}` |
| `AdminPush` | event S→C (admins) | `{kind: string, data: any}` live log/feedback/purchase pushes |
| `GetData` | func | `() -> {ok, data}` full sanitized snapshot |
| `BuyProducts` | func | `(cart: {[productId]=crates}) -> {ok,msg}` |
| `PlaceItem` | func | `(itemId, x, z, r) -> {ok,msg,data={uid}}` |
| `MoveItem` | func | `(uid, x, z, r) -> {ok,msg}` |
| `RemoveItem` | func | `(uid) -> {ok,msg}` (refund `GameConfig.SellRefund`) |
| `SetShelfProduct` | func | `(uid, productId) -> {ok,msg}` (returns old stock to inventory) |
| `RestockShelf` | func | `(uid) -> {ok,msg,data={added}}` |
| `BuyExpansion` | func | `() -> {ok,msg}` |
| `HireStaff` / `UpgradeStaff` / `FireStaff` | func | `(staffId)` / `(uid)` / `(uid)` -> `{ok,msg}` |
| `EquipItem` | func | `(equipId or nil) -> {ok,msg}` |
| `BuyEquipment` | func | `(equipId) -> {ok,msg}` |
| `RedeemCode` | func | `(code) -> {ok,msg}` |
| `SubmitFeedback` | func | `(text, rating 1..5) -> {ok,msg}` |
| `SaveSettings` | func | `(settings table) -> {ok}` |
| `ClaimObjective` | func | `(objectiveId) -> {ok,msg}` |
| `TeleportHome` | func | `() -> {ok}` |
| `Admin` | func | `(action: string, args: table) -> {ok,msg,data}` — see §11 |

Server never trusts client numbers: validate types, ranges, ownership, affordability, cooldowns.

## 5. Time

All timestamps (buff/event/countdown `endsAt`, persisted expiries) use
`workspace:GetServerTimeNow()` (unix seconds, synced on clients). Never send `os.clock()` values.

## 6. Player data — `DataService` (server)

DataStore `BlockyMarket_PlayerData_v1`, key `"u_" .. userId`. Stored record:
`{ data = <DATA>, lock = {jobId, t} }` (session lock; steal after 600 s; retry with backoff).
If DataStores are unavailable (Studio without API access) data works in memory and a warning
`Notify` is sent ("Data won't save in this session").

```lua
DATA = {
  version = 1,
  cash = GameConfig.StartingCash, totalEarned = 0, level = 1, xp = 0,
  inventory = {},            -- [productId] = units in the backroom
  equipment = {},            -- [equipId] = true (owned)
  equipped = nil,            -- equipId?
  placed = <starter layout>, -- [uid: string] = {id=buildableId, x=int, z=int, r=0..3, product=productId?, stock=int}
  nextUid = <n>,
  expansion = 1,             -- index into GameConfig.Store.Expansions (1 = starting size)
  staff = {},                -- [uid: string] = {id=staffId, level=int}
  index = {},                -- [speciesId] = {served=int, mutations={[mutationId]=true}, sizes={[sizeId]=true}}
  objectives = {day=0, daily={}, progress={}, claimed={}, tutorial=1},
  settings = {music=0.5, sfx=0.8, ambience=0.6, register=0.8, graphics="High", fov=70,
              sensitivity=1, notifications=true, tips=true, autosave=true},
  stats = {served=0, rareServed=0, playtime=0, robuxSpent=0, firstJoin=0, lastJoin=0, restocks=0},
  personalBuffs = {},        -- [buffKey] = {mult=number, endsAt=number}
  codes = {},                -- [CODE] = true
  receipts = {},             -- [purchaseId] = time  (NOT replicated)
}
```

API (exact):

```lua
DataService.PlayerLoaded      -- Signal(player, data)
DataService.PlayerReleasing   -- Signal(player, data)  fired before final save on leave
DataService:Get(player) -> data?               -- live table
DataService:WaitForData(player, timeout?) -> data?
DataService:IsLoaded(player) -> boolean
DataService:Set(player, key, value)            -- replace top-level key + replicate DataChanged
DataService:Update(player, key, fn(old) -> new)
DataService:MarkChanged(player, key)           -- after mutating a nested table in place
DataService:Save(player) -> boolean
DataService:LoadOffline(userId) -> data?       -- read-only view for admin lookup
DataService:UpdateOffline(userId, fn(data) -> data) -> boolean   -- only if not in an active session
DataService:Wipe(player)                        -- reset to defaults (owner admin)
DataService:IsTemporary() -> boolean           -- DataStores unavailable
```

Replicated keys = all except `receipts`. Autosave every `GameConfig.AutosaveInterval`; BindToClose
saves everyone. Migrations by `version`.

Leaderstats (EconomyService): `leaderstats` folder with `NumberValue "Cash"`, `IntValue "Level"`,
`IntValue "Served"`.

Player attributes set by server (clients read them): `AdminRank` ("Owner"|"Admin"|"Moderator"|nil),
`PlotIndex` (int), `VIP` (bool), `Pass_<passKey>` (bool), `Frozen` (bool).
Workspace attributes: `Weather` (string), `EventId` (string or ""), `EventEndsAt` (number),
`DayCycle` (bool).

## 7. Shared config IDs (exact keys)

Rarities (`Config/Rarities`, ordered list + lookup): `common, uncommon, rare, epic, legendary, mythic`.
Each: `{id, name, order, weight, spendMult, color: Color3, gradient: {Color3, Color3}, xp}`.

Sizes (`Config/Traits.Sizes`): `normal (1x scale, 1x pay), big (1.35, 1.5x), giant (1.8, 3x), mega (2.6, 10x)`.
Mutations (`Config/Traits.Mutations`): `none, golden (2x), diamond (5x), rainbow (10x), cosmic (25x)`.

Species (`Config/Animals`), `{id, name, emoji, rarity, archetype, favorite, colors={...}}`:
- common: `chicken, pig, bunny, duck`
- uncommon: `cow, sheep, goat, dog`
- rare: `fox, cat, panda, penguin`
- epic: `tiger, polar_bear, owl`
- legendary: `unicorn, dragon`
- mythic: `phoenix`
Archetypes: `quadruped` (4 legs), `bird` (2 legs + wings), `biped` (penguin/owl style upright).

Products (`Config/Products`), `{id, name, emoji, category, crateCost, unitsPerCrate, sellPrice, unlockLevel, color, description}`:
`apples, bananas, carrots, bread, milk, water, juice, chips, cookies, chocolate, icecream, fish, cheese, honey, cake, golden_apple`.
Categories: `groceries, bakery, drinks, snacks, frozen, special`.

Buildables (`Config/Buildables`), `{id, name, emoji, category, price, unlockLevel, footprint={w,d}, appeal, shelf={categories={...}, capacity}?, checkout={speed, queue}?, storage=number?, description}`:
- shelves: `grocery_shelf, fruit_stand, bakery_rack, drink_cooler, snack_display, freezer_unit, refrigerator, honey_stand, premium_display`
- checkout: `checkout_counter, cash_register, self_checkout`
- storage: `storage_rack`
- decor: `potted_plant, indoor_plant, wall_poster, lamp, store_sign, trash_bin, security_camera, weighing_scale, cleaning_station, hay_bale, flower_bed, animal_statue, fountain`
- structure: `basic_wall, glass_window, floor_tile`
Categories: `shelves, checkout, storage, decor, structure`. `Buildables.StarterLayout` = list of
`{id, x, z, r, product, stock}` used for new players (1 checkout_counter + 2 shelves, stocked).

Staff (`Config/Staff`), `{id, name, species, role, hireCost, unlockLevel, baseSpeed, description}`:
roles `cashier, stocker, manager, janitor`. IDs: `penny_penguin (cashier), daisy_dog (cashier),
bruno_bear (stocker), fritz_fox (stocker), olli_owl (manager), goldie_goat (manager), sammy_sheep (janitor)`.
`Staff.MaxLevel = 10`, `Staff.upgradeCost(staffDef, level)`, `Staff.MaxPerRole[expansion]`.

Equipment (`Config/Equipment`): `basic_cart, speed_skates, restock_scanner, golden_cart (pass)`;
`{id, name, emoji, price, unlockLevel, walkSpeedBonus, restockBonus, tipBonus, pass=passKey?}`.

Buffs (`Config/Buffs`) keys: `luck` (rarity luck, max 10), `money_rush` (cash ×, max 100),
`customer_rush` (spawn speed ×, max 10), `mutation_chance` (max 10), `size_chance` (max 20),
`lucky_customers` (best-of-N size+mutation rolls, max 100), `xp_boost` (max 10).
Each `{key, name, emoji, description, max, presets={2,3,5,10}, color}`.

Events (`Config/Events`): `golden_hour, animal_parade, rainbow_rain, meteor_shower, night_market`;
`{id, name, emoji, description, duration, color, buffs={[buffKey]=mult}, weather=?, clockTime=?}`.
`Events.AutoInterval = {min=1200, max=1800}`.

Monetization (`Config/Monetization`):
gamepasses `vip, double_cash, lucky_boost, extra_storage, fast_workers, golden_cart`;
dev products `cash_small, cash_medium, cash_large, luck_15m, cash_15m, server_luck_15m, starter_pack`.
Each `{key, id = 0 (placeholder), name, emoji, priceText = "R$ 99", description, ...reward fields}`.
An `id` of 0 means "not configured" — the client shows a friendly toast instead of prompting.

Weather IDs: `clear, rain, snow, fog, rainbow`. VFX effect IDs: `fireworks, confetti, beam,
coin_rain, sparkle, snow_burst, rainbow_sky`. Window names (UI/Windows): `Shop, Premium, Inventory,
Staff, Build, Index, Settings, Codes, Feedback, Admin, Objectives`. Sound names (Config/Sounds &
UI/Sound): `Click, Hover, Open, Close, Purchase, Error, Notify, Cash, LevelUp, Rare, Place, Countdown`.

## 8. Shared utilities

- `Util/Signal`: `Signal.new()`, `:Connect(fn) -> {Disconnect}`, `:Once`, `:Fire(...)`, `:Wait()`, `:DisconnectAll()`.
- `Util/Maid`: `Maid.new()`, `:Give(conn|instance|fn)`, `:Clean()`.
- `Util/Format`: `Format.number(n)` → "1,234"; `Format.short(n)` → "1.2K/3.4M/5.6B/7.8T/…";
  `Format.cash(n)` → "$1.2K"; `Format.time(seconds)` → "1:05" / "1:02:03"; `Format.percent(x)`.
- `Util/Table`: `deepCopy`, `reconcile(target, template)`, `count`, `keys`, `shuffle(t, rng)`.
- `Util/Luck`: pure functions (no services):
  `Luck.pickRarity(luck: number, rng?) -> rarityId` (weights of rare+ tiers × luck, renormalized);
  `Luck.pickSize(sizeMult, rolls, rng?) -> sizeId`; `Luck.pickMutation(mutMult, rolls, rng?) -> mutationId`
  (`rolls` = best-of-N from lucky_customers); `Luck.pickSpecies(rarityId, rng?) -> speciesId`;
  `Luck.roll(mults: {luck, size_chance, mutation_chance, lucky_customers}, rng?) -> {species, rarity, size, mutation}`;
  `Luck.payMultiplier(rarity, size, mutation) -> number`.
- `Util/Grid` (store placement math, pure). Cell size `Grid.SIZE = 4` studs. Plot `origin` CFrame =
  front-center of the store floor (floor top surface), LookVector points OUT of the store toward the
  hub; local **+Z goes into the store**. Cells: `x ∈ [-w/2, w/2-1]` (w is even), `z ∈ [0, d-1]`
  (z = 0 front row). Expanding w/d never invalidates existing cells.
  `Grid.rotatedFootprint(fw, fd, r) -> w, d`; `Grid.cells(x, z, fw, fd, r) -> {{x,z}}`;
  `Grid.localCFrame(x, z, fw, fd, r) -> CFrame` (footprint center, floor level, rotated r*90°);
  `Grid.worldCFrame(origin, x, z, fw, fd, r)`; `Grid.inBounds(x, z, fw, fd, r, w, d) -> boolean`;
  `Grid.isReserved(x, z) -> boolean` (door corridor x ∈ {-1,0}, z ∈ {0,1,2} is always free);
  `Grid.fromWorld(origin, position, fw, fd, r) -> x, z` (snap a world point to the footprint's anchor cell).
- `Config/World`: `World.HubCenter`, `World.HubRadius`, `World.PlotCount = 6`, `World.PlotRadius`,
  `World.getPlotOrigin(index) -> CFrame` (pure), `World.getCustomerSpawn(index) -> CFrame`,
  `World.MapHalfSize`, palette colors. Plots sit on a ring around the hub; each store front faces the hub.

## 9. BlockModels (shared, used by server AND client)

```lua
BlockModels.animal(speciesId, opts?) -> Model
  -- opts = {size = sizeId?, mutation = mutationId?, humanoid = boolean?, anchored = boolean?, name = string?}
  -- PrimaryPart "Root" (invisible). With humanoid=true: Root is the HumanoidRootPart (named
  -- "HumanoidRootPart"), a Humanoid with correct HipHeight is added, all visual parts are massless,
  -- CanCollide=false, joined to Root with Motor6Ds named: Head, Body, LegFL, LegFR, LegBL, LegBR
  -- (quadruped) or LegL, LegR, WingL, WingR (bird/biped), Tail (if any).
  -- Model attributes: Species, Rarity, Size, Mutation, Archetype. CollectionService tag "BlockAnimal".
BlockModels.prop(buildableId, opts?) -> Model
  -- anchored; PrimaryPart "Base" with pivot at footprint center on the floor (y = 0 of the model is the floor).
  -- Shelves: Folder "Slots" of small invisible Parts where stock blocks appear; Attachment "Access"
  -- on Base (where a customer/stocker stands, in front of the shelf, at floor level).
  -- Checkouts: Attachments on Base "Register", "Cashier" (behind counter), "Queue1".."Queue4" (in front, in a line).
  -- Attributes: BuildableId. Tag "BlockProp".
BlockModels.setShelfStock(model, productId?, fraction: number)   -- fills slots with product-colored mini blocks
BlockModels.applyMutation(model, mutationId)                     -- recolor/material/particles; rainbow is animated client-side
BlockModels.block(props) -> Part                                  -- helper: {Size, CFrame, Color, Material?, Parent?, Name?, Transparency?, CanCollide?}
BlockModels.nature(kind, opts?) -> Model                          -- anchored map decoration, pivot at ground level
  -- kinds: oak_tree, pine_tree, cherry_tree, bush, flower, tall_grass, rock, fence, lamp_post, bench,
  --        cloud, mushroom, hay_bale, crate_stack
  -- opts = {seed = number?, color = Color3?, scale = number?}
```
Animals and props are **data-driven**: `Animals.spec(speciesId, opts) / Props.spec(id)` return pure
part lists (sizes/offsets/colors, no Instances) that `BlockModels` instantiates. A preview harness in
`tools/preview/` renders those specs with three.js so the look can be reviewed outside Studio.
All parts: `Anchored` per opts, `TopSurface/BottomSurface = Smooth`, materials mostly
`SmoothPlastic`/`Plastic`/`Grass`/`Wood`/`Neon` — Minecraft-like voxel look with slight color jitter.

## 10. Server services (owner → public API)

- **NotifyService**: `:Send(player, text, kind?, icon?, duration?)`, `:SendAll(text, kind?, icon?)`,
  `:Announce(payload, players?)` (fires `Announce`), `:Countdown(text, seconds, color?)`.
- **CrossServerService**: `:Publish(topic, data)`, `:Subscribe(topic, fn(data))`; local servers also
  receive their own messages exactly once; MessagingService failures are pcall'ed; works in Studio as local-only.
- **WorldService**: builds the map in `Init` via `World/MapBuilder.Build()`; `:GetHubCFrame()`,
  `:SetTime(clock)`, `:SetDayCycle(on, speed)`, `:SetWeather(id)`, `:SetGravity(g)`, `:GetState()`.
- **EconomyService**: `:AddCash(player, amount, source?)` (raw), `:SpendCash(player, amount) -> boolean`,
  `:CanAfford(player, amount)`, `:GetCashMultiplier(player) -> number`, `:AddXP(player, amount)`
  (applies xp_boost, handles level ups, fires `LevelUp`), `:SetLevel(player, level)`,
  `.LeveledUp` Signal(player, level).
- **PlotService**: `.PlotAssigned` Signal(player, plot); `.ItemPlaced`/`.ItemRemoved` Signal(player, uid);
  `:GetPlot(player) -> plot?` where `plot = {index, owner, origin: CFrame, model: Model, items: Folder, w, d}`;
  `:GetShelves(player) -> {{uid, itemId, product, stock, capacity, access: CFrame, model}}`;
  `:TakeFromShelf(player, uid, amount) -> taken`; `:RestockShelf(player, uid, maxUnits?) -> added`;
  `:GetCheckouts(player) -> {{uid, itemId, model, register: CFrame, cashier: CFrame, queue: {CFrame}, speed}}`;
  `:GetEntrance(player) -> {spawn: CFrame, door: CFrame, exit: CFrame}`; `:GetBackroom(player) -> CFrame`;
  `:GetAppeal(player) -> number`; `:GetBackroomCapacity(player) -> number`; `:GetBackroomUsed(player)`;
  `:TeleportHome(player)`. Handles remotes PlaceItem/MoveItem/RemoveItem/SetShelfProduct/RestockShelf/
  BuyExpansion/TeleportHome. Shelves get a ProximityPrompt "Restock" (owner only), checkouts a
  ProximityPrompt "Checkout" (owner only → `CustomerService:ServeNext(player, uid, "player")`).
- **CustomerService**: `:ServeNext(player, checkoutUid, by) -> boolean`, `:GetQueueLength(player, uid)`,
  `:SpawnCustomer(player, overrides?) -> boolean` (overrides `{species, rarity, size, mutation}`),
  `:GetActiveCount(player?)`, `:ClearPlot(player)`, `.CustomerServed` Signal(player, info).
  Pay = Σ(product sellPrice) × Luck.payMultiplier × EconomyService:GetCashMultiplier × (1 + favorite tip).
- **StaffService**: remotes HireStaff/UpgradeStaff/FireStaff; NPC staff in the store;
  `:GetIncomeBonus(player) -> number` (managers, e.g. 0.15), `:GetAppealBonus(player)`, `:ClearPlot(player)`.
- **ShopService**: remotes BuyProducts/BuyEquipment/EquipItem; `:GiveProduct(player, productId, units) -> added`.
- **MonetizationService**: `:HasPass(player, passKey) -> boolean`, `.PassesChanged` Signal(player);
  ProcessReceipt (idempotent via `data.receipts`), grants rewards, calls
  `Registry.AdminService:RecordRevenue(player, key, robux)`.
- **BuffService**: `:GetMultiplier(player?, buffKey) -> number` (global × personal × pass × event,
  clamped to Buffs max where sensible), `:StartGlobal(buffKey, mult, seconds, byName, scope)`,
  `:StopGlobal(buffKey, scope)`, `:StopAll(scope)`, `:AddPersonal(player, buffKey, mult, seconds)`,
  `:GetGlobal() -> table`, `.Changed` Signal. Scope `"server"|"all"` (all → CrossServerService).
  Shows a giant hub billboard ("LUCK x2 — Activated by @Name", light beam) while global buffs run.
- **EventService**: `:StartEvent(id, seconds?, byName, scope)`, `:StopEvent(scope)`, `:GetActive()`,
  `:GetBuffMultiplier(buffKey) -> number`; auto events on a timer; meteor_shower drops collectible coin blocks.
- **ObjectiveService**: `:Progress(player, stat, amount)` stats: `served, earned, restock, placed,
  hired, servedRare, servedGiant, servedMutated, buyCrate, level, expansion`; tutorial chain + 3 daily
  objectives; ClaimObjective remote.
- **CodeService**: RedeemCode remote; `:CreateCode(def, byName)`, `:DeleteCode(code)`, `:ListCodes()`.
- **FeedbackService**: SubmitFeedback remote (cooldown); `:List(limit)`, `:Delete(id)`.
- **AdminService**: `:GetRank(player)`, `:HasPermission(player, perm)`, `:Log(actorName, action, details)`,
  `:RecordRevenue(player, key, robux)`, ban check on join, handles the `Admin` remote (§11).
- **ChatService**: chat tags handled on clients via player attributes (no server API needed).

## 11. Admin protocol (`Admin` RemoteFunction)

Ranks: `Owner > Admin > Moderator`. `Config/Admin`: `Owners`, `Admins`, `Moderators` (userId lists),
`GroupId`, `GroupRanks`, `StudioRank = "Owner"`, the game creator is always Owner. Persistent extra
admins in DataStore `BlockyMarket_Admins_v1`. Permissions per rank in `Config/Admin.Permissions`.

`(action, args) -> {ok, msg, data}`. `scope` = `"server"|"all"` where relevant.

- bootstrap: `bootstrap {} -> {rank, permissions, jobId, buffs, event, world}`
- players: `listPlayers`, `kick {userId, reason}`, `ban {userId|name, minutes(0=perm), reason}`,
  `unban {userId}`, `teleportTo {userId}`, `bring {userId}`, `freeze {userId, on}`, `respawn {userId}`,
  `giveCash {userId, amount}`, `setLevel {userId, level}`, `giveBuff {userId, buff, mult, minutes}`,
  `spawnCustomer {userId, species?, rarity?, size?, mutation?}`, `resetData {userId}` (Owner)
- buffs: `getBuffs`, `startBuff {buff, mult, minutes, scope}`, `stopBuff {buff, scope}`, `stopAllBuffs {scope}`
- vfx: `vfx {effect, target: "all"|"hub"|userId, scope}`
- events: `getEvents`, `startEvent {eventId, minutes, scope}`, `stopEvent {scope}`
- messages: `announce {text, mode, color: Color3, seconds, scope}`, `countdown {text, seconds, scope}`, `cancelCountdown {scope}`
- world: `getWorld`, `setTime {clockTime, scope}`, `setDayCycle {enabled, speed}`, `setWeather {weather, scope}`, `setGravity {gravity}`
- logs: `getLogs {limit}` -> `{{t, actor, action, details}}`
- admins: `listAdmins`, `addAdmin {userId|name, rank}`, `removeAdmin {userId}`
- economy: `economyStats`, `giveCashAll {amount, scope}`
- lookup: `lookup {query}` -> `{userId, name, online, cash, level, xp, served, playtime, firstJoin, lastJoin, robuxSpent, banned}`,
  `offlineGiveCash {userId, amount}`
- codes: `listCodes`, `createCode {code, rewardType: "cash"|"buff", amount, buff, mult, minutes, maxUses, expiresHours}`, `deleteCode {code}`
- feedback: `listFeedback {limit}`, `deleteFeedback {id}`
- revenue: `revenue` -> `{session, total, today, days={{day, robux}}, recent={{t, name, product, robux}}, top={{name, robux, count}}}`
- perf: `perf` -> `{fps, heartbeatMs, memoryMb, instances, parts, players, maxPlayers, npcs, uptime, jobId, placeVersion, budgets={get, set, update}}`

Every successful action is logged (`AdminService:Log`) and pushed to online admins via `AdminPush`.

## 12. Client

- `State`: `State.ready()` (yields until GetData returned), `State.get(key)`, `State.data`,
  `State.onChanged(key, fn(new, old)) -> connection`, `State.buffs` + `State.onBuffs(fn)`,
  `State.rank()` (AdminRank attribute), `State.hasPass(passKey)`.
- `UI/Theme`, `UI/Kit`, `UI/Windows`, `UI/Sound` — the shared design system (see the modules'
  header comments for the full API). **All UI must be built with Kit** so the whole game looks the same.
- Player attributes for client flow: `BM_Loaded` (set true by LoadingScreen when it finishes),
  `BM_InMenu` (true while the main menu is shown; MenuController sets false on PLAY). HUD and
  gameplay windows only show when `BM_InMenu == false`.
- Keybinds: `B` Shop, `P` Premium, `G` Inventory, `H` Staff, `C` Build, `I` Index, `F2` Admin
  (admins only), `Esc`-like close via the window's X / backdrop.

## 13. Visual direction ("1000x krasser")

Chunky, bubbly simulator style built on the original brand palette (grass green / gold / cream):
thick dark outlines (UIStroke 3-4px) on panels and text, vertical gradients, a darker "lip" under
buttons, hover lift + press squash tweens, pop-in window animations with blur, shine sweeps on
premium items, animated rotating gradients for legendary/mythic rarities, spinning 3D block-animal
previews in ViewportFrames, count-up numbers, floating "+$" popups, confetti on level up.
Fonts: `Enum.Font.LuckiestGuy` (titles), `Enum.Font.FredokaOne` (headings/buttons),
`Enum.Font.GothamBold` / `GothamBlack` (small text). Icons: emoji in TextLabels (no image IDs needed).
The Admin Panel follows the reference video: red gradient header with crown + rank badge,
colorful left tab rail, dark slate content, yellow buff cards with x2/x3/x5/x10 pills,
START/STOP buttons, THIS SERVER / ALL SERVERS toggle, status bar at the bottom.
Responsive: one `UIScale` per ScreenGui driven by viewport size; works on phone (touch) and PC.
