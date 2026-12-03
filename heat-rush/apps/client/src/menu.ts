import { ITEMS, SHOP_SKUS, SIDES, sideNameKey, type Side } from '@heatrush/content';
import {
  MAX_SELL_ITEMS,
  inventoryQty,
  type AccountApi,
  type ApiFailure,
  type ApiResult,
  type InventoryLine,
  type LockerView,
  type MeView,
  type ShopOffer,
} from './account';
import { bindText, el } from './dom';
import { msg, type Message, type TextKey } from './i18n';
import { icon, sideIcon } from './icons';
import {
  FenceSelection,
  PRYBAR_CHARGE_SKU,
  PRYBAR_SKU,
  apiErrorKey,
  needsLockerReload,
  periodMinutes,
} from './loop-model';

/** Was das Menü gerade zeigt. */
export type MenuMode =
  /** Vor dem Einstieg und nach einer Runde: Seitenwahl. lines: Meldungen (Ende, Abbruch, Fehler). */
  | { readonly kind: 'lobby'; readonly lines: readonly Message[] }
  /** Nach der Extraction in derselben Verbindung: Countdown bis zum Wiedereinstieg. */
  | { readonly kind: 'extracted'; readonly seconds: number | null };

/** Was das Menü zeigt, für den Browser-Test (nur, was auch auf dem Bildschirm steht). */
export interface MenuDebug {
  visible: boolean;
  mode: MenuMode['kind'];
  cash: number | null;
  inCity: boolean | null;
  locker: number;
  /** Summe der Hehler-Preise im Schließfach (für den Rauchtest: Verkauf hebt Cash um genau das). */
  lockerValue: number;
  period: number | null;
}

export interface MenuHandlers {
  /** Einstieg auf dieser Seite (holt ein Ticket über /api/join). */
  onPlay(side: Side): void;
  /** Wiedereinstieg nach der Extraction (Aktion Respawn, die Wartezeit prüft der Server). */
  onReenter(): void;
  /** Neuer Stand des Brecheisens aus dem Schließfach (für den Hinweis am Geldautomaten). */
  onPrybar(owned: boolean): void;
}

const SIDE_HINTS: Readonly<Record<Side, TextKey>> = Object.freeze({
  crew: 'side.crewHint',
  police: 'side.policeHint',
});
/** Wartezeiten der automatischen Wiederholung nach einem Netzfehler (derselbe Schlüssel). */
const RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
const PERIOD_REFRESH_MS = 15_000;

/** Kleine Hilfe: ein Element mit übersetztem Text. */
function textEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  message: Message,
): HTMLElementTagNameMap[K] {
  const element = el(tag, className);
  bindText(element, message);
  return element;
}

function owns(inventory: readonly InventoryLine[], sku: string | null): boolean {
  return sku !== null && inventoryQty(inventory, sku) > 0;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Menü zwischen den Einsätzen (Entwurf M4, Abschnitt 6): Kontostand, Ruf, Schließfach, Hehler
 * und Laden, dazu Seitenwahl oder Countdown bis zum Wiedereinstieg.
 *
 * Alle Werte kommen von der API, der Client rechnet keinen Preis und keinen Kontostand. Während
 * die Figur in der Stadt ist (in_city), sind Verkaufen und Kaufen gesperrt und erklärt. Jede
 * Schreibanfrage trägt einen neuen Schlüssel, nach einem Netzfehler geht derselbe noch einmal
 * raus (account.ts). Im Querformat zwei Spalten, alles innerhalb der Sicherheitsränder.
 */
export class Menu {
  private readonly root = el('div', 'menu');
  private readonly account = el('div', 'menu-account');
  private readonly status = el('div', 'menu-status');
  private readonly play = el('div', 'menu-play');
  private readonly fence = el('section', 'menu-section menu-fence');
  private readonly fenceInfo = el('p', 'menu-info');
  private readonly fenceList = el('ul', 'menu-list');
  private readonly fenceStatus = el('p', 'menu-line');
  private readonly sellButton = el('button', 'menu-action');
  private readonly shop = el('section', 'menu-section menu-shop');
  private readonly shopInfo = el('p', 'menu-info');
  private readonly shopList = el('ul', 'menu-list');
  private readonly shopStatus = el('p', 'menu-line');
  private readonly cityNote = el('p', 'menu-city');
  private readonly reenterButton = el('button', 'menu-action menu-reenter');
  private readonly reenterText = el('p', 'menu-line');
  private readonly selection = new FenceSelection();
  private me: MeView | null = null;
  private locker: LockerView | null = null;
  private lockerAtMs = 0;
  private offers: ShopOffer[] = [];
  private mode: MenuMode = { kind: 'lobby', lines: [] };
  private busy = false;
  private periodTimer: ReturnType<typeof setInterval> | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly api: AccountApi,
    private readonly handlers: MenuHandlers,
  ) {
    this.root.setAttribute('role', 'dialog');
    bindText(this.root, msg('menu.title'), 'aria-label');
    const left = el('div', 'menu-column');
    const title = el('h1', 'menu-title');
    const titleText = el('span');
    bindText(titleText, msg('menu.title'));
    title.append(icon('locker'), titleText);
    left.append(title, this.account, this.status, this.play);

    const right = el('div', 'menu-column');
    const fenceTitle = el('h2');
    fenceTitle.append(icon('cash'), textEl('span', '', msg('fence.title')));
    bindText(this.sellButton, msg('fence.sell'));
    this.sellButton.type = 'button';
    this.sellButton.addEventListener('click', () => void this.sell());
    this.fence.append(
      fenceTitle,
      this.fenceInfo,
      this.fenceList,
      this.sellButton,
      this.fenceStatus,
    );
    const shopTitle = el('h2');
    shopTitle.append(icon('shop'), textEl('span', '', msg('shop.title')));
    this.shop.append(shopTitle, this.shopInfo, this.shopList, this.shopStatus);
    bindText(this.cityNote, msg('menu.inCity'));
    this.cityNote.hidden = true;
    right.append(this.cityNote, this.fence, this.shop);

    const panel = el('div', 'menu-panel');
    panel.append(left, right);
    this.root.append(panel);

    this.reenterButton.type = 'button';
    bindText(this.reenterButton, msg('combat.respawn'));
    this.reenterButton.addEventListener('click', () => this.handlers.onReenter());
    this.root.hidden = true;
    document.body.append(this.root);
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  /** Zeigt das Menü und lädt Konto, Schließfach und Laden neu (auch wenn es schon offen ist). */
  show(mode: MenuMode): void {
    this.setMode(mode);
    this.root.hidden = false;
    void this.refresh();
    this.periodTimer ??= setInterval(() => this.tickPeriod(), PERIOD_REFRESH_MS);
  }

  /** Nur der Countdown ändert sich (einmal pro Frame aufrufbar, setzt DOM nur bei Änderung). */
  setMode(mode: MenuMode): void {
    const previous = this.mode;
    this.mode = mode;
    const same =
      previous.kind === mode.kind &&
      (mode.kind === 'extracted'
        ? previous.kind === 'extracted' && previous.seconds === mode.seconds
        : previous.kind === 'lobby' && previous.lines === mode.lines);
    if (same && this.play.childElementCount > 0) return;
    this.renderPlay();
  }

  hide(): void {
    this.root.hidden = true;
    if (this.periodTimer !== null) {
      clearInterval(this.periodTimer);
      this.periodTimer = null;
    }
  }

  /** Lädt Konto, Schließfach und Laden (parallel, Fehler je Bereich). */
  refresh(): Promise<void> {
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const [me, locker, shop] = await Promise.all([
      this.api.me(),
      this.api.locker(),
      this.api.shop(),
    ]);
    if (me.ok) this.me = me.value;
    if (locker.ok) this.setLocker(locker.value);
    if (shop.ok) this.offers = shop.value;
    this.renderAccount(me.ok ? null : me.error);
    this.renderFence(locker.ok ? null : msg(apiErrorKey(locker.error)));
    this.renderShop(shop.ok ? null : msg(apiErrorKey(shop.error)));
  }

  private setLocker(view: LockerView): void {
    this.locker = view;
    this.lockerAtMs = performance.now();
    this.selection.retain(view.items.map((item) => item.id));
    this.handlers.onPrybar(owns(view.inventory, PRYBAR_SKU));
  }

  private tickPeriod(): void {
    if (this.root.hidden || !this.locker) return;
    const minutes = periodMinutes(this.locker.expiresInS, performance.now() - this.lockerAtMs);
    if (minutes <= 0) void this.reloadLocker();
    else this.renderFenceInfo();
  }

  private async reloadLocker(): Promise<void> {
    const locker = await this.api.locker();
    if (locker.ok) this.setLocker(locker.value);
    this.renderFence(locker.ok ? null : msg(apiErrorKey(locker.error)));
    this.renderShop(null);
  }

  // -------------------------------------------------------------------------
  // Schreiben: Verkaufen und Kaufen
  // -------------------------------------------------------------------------

  /**
   * Schickt einen Wunsch und wiederholt ihn nach einem Netzfehler mit demselben Schlüssel.
   * Andere Fehler sind endgültig und gehen an den Spieler.
   */
  private async withRetry<T>(
    request: () => Promise<ApiResult<T>>,
    line: HTMLElement,
  ): Promise<ApiResult<T>> {
    let result = await request();
    for (const delay of RETRY_DELAYS_MS) {
      if (result.ok || result.error !== 'network') break;
      bindText(line, msg('menu.retrying'));
      await wait(delay);
      result = await request();
    }
    return result;
  }

  private async sell(): Promise<void> {
    const locker = this.locker;
    if (this.busy || !locker || this.me?.inCity !== false) return;
    const ids = this.selection.list(MAX_SELL_ITEMS);
    if (ids.length === 0) {
      bindText(this.fenceStatus, msg('fence.nothing'));
      return;
    }
    this.busy = true;
    this.renderFence(null);
    const result = await this.withRetry(() => this.api.sell(locker.period, ids), this.fenceStatus);
    this.busy = false;
    if (result.ok) {
      this.selection.clear();
      if (this.me) this.me = { ...this.me, cash: result.value.balance };
      await this.reloadLocker();
      bindText(
        this.fenceStatus,
        msg('fence.sold', { count: result.value.sold, cash: result.value.cash }),
      );
      this.renderAccount(null);
      return;
    }
    await this.afterError(result.error);
    bindText(this.fenceStatus, msg(apiErrorKey(result.error)));
  }

  private async buy(sku: string): Promise<void> {
    if (this.busy || this.me?.inCity !== false) return;
    this.busy = true;
    this.renderShop(null);
    const result = await this.withRetry(() => this.api.buy(sku, 1), this.shopStatus);
    this.busy = false;
    if (result.ok) {
      if (this.me) this.me = { ...this.me, cash: result.value.balance };
      if (this.locker) {
        this.locker = { ...this.locker, inventory: result.value.inventory };
        this.handlers.onPrybar(owns(result.value.inventory, PRYBAR_SKU));
      }
      this.renderAccount(null);
      this.renderShop(null);
      return;
    }
    await this.afterError(result.error);
    this.renderShop(msg(apiErrorKey(result.error)));
  }

  private async afterError(error: ApiFailure): Promise<void> {
    if (needsLockerReload(error)) await this.reloadLocker();
    if (error === 'in_city') {
      const me = await this.api.me();
      if (me.ok) this.me = me.value;
      this.renderAccount(null);
    }
  }

  // -------------------------------------------------------------------------
  // Darstellung
  // -------------------------------------------------------------------------

  private renderPlay(): void {
    const mode = this.mode;
    const children: HTMLElement[] = [];
    if (mode.kind === 'lobby') {
      for (const line of mode.lines) children.push(textEl('p', 'menu-line', line));
      children.push(textEl('h2', 'menu-play-title', msg('side.choose')));
      const group = el('div', 'side-choice');
      group.setAttribute('role', 'group');
      bindText(group, msg('menu.play'), 'aria-label');
      for (const side of SIDES) {
        const button = el('button', `side-button side-${side}`);
        button.type = 'button';
        // Für den Rauchtest: Er wählt die Seite über dieses Attribut, wie zuvor im Dialog.
        button.dataset.side = side;
        button.append(
          sideIcon(side),
          textEl('span', 'side-name', msg(sideNameKey(side))),
          textEl('span', 'side-hint', msg(SIDE_HINTS[side])),
        );
        button.addEventListener('click', () => this.handlers.onPlay(side));
        group.append(button);
      }
      children.push(group);
    } else {
      const seconds = mode.seconds;
      children.push(textEl('p', 'menu-line', msg('status.extracted')));
      if (seconds !== null) {
        bindText(this.reenterText, msg('menu.reentry', { seconds }));
        children.push(this.reenterText);
      }
      this.reenterButton.disabled = seconds !== null;
      children.push(this.reenterButton);
    }
    this.play.replaceChildren(...children);
  }

  private renderAccount(error: ApiFailure | null): void {
    const me = this.me;
    const rows: HTMLElement[] = [];
    if (me) {
      const name = el('p', 'menu-name');
      // Der Name kommt vom Server und kann von anderen gewählt sein: nur als Text.
      name.textContent = me.name;
      rows.push(
        name,
        textEl('p', 'menu-line', msg('menu.balance', { cash: me.cash })),
        textEl('p', 'menu-line', msg('menu.rep', { rep: me.rep })),
        textEl('p', 'menu-line', msg('menu.rank', { rank: me.rankPoints })),
      );
    }
    this.account.replaceChildren(...rows);
    const status: HTMLElement[] = [];
    if (error !== null) status.push(textEl('p', 'menu-line menu-error', msg(apiErrorKey(error))));
    if (me) {
      // Absturz (8.6): die offene Meldung mit der Entschädigung.
      for (const cash of me.compensations) {
        status.push(textEl('p', 'menu-line', msg('round.aborted')));
        status.push(textEl('p', 'menu-line', msg('payout.amount', { cash, rep: 0 })));
      }
    }
    this.status.replaceChildren(...status);
    const locked = me?.inCity === true;
    this.cityNote.hidden = !locked;
    this.root.classList.toggle('in-city', locked);
  }

  private renderFenceInfo(): void {
    const locker = this.locker;
    if (!locker) {
      this.fenceInfo.textContent = '';
      return;
    }
    const minutes = periodMinutes(locker.expiresInS, performance.now() - this.lockerAtMs);
    const count = msg('locker.count', { count: locker.items.length });
    bindText(this.fenceInfo, locker.items.length === 0 ? msg('locker.empty') : count);
    this.fenceInfo.dataset.period = String(minutes);
    this.fence.dataset.minutes = String(minutes);
    const period = this.fence.querySelector('.menu-period') ?? el('p', 'menu-period menu-info');
    bindText(period, msg('fence.period', { minutes }));
    if (!period.isConnected) this.fenceInfo.after(period);
  }

  private renderFence(error: Message | null): void {
    this.renderFenceInfo();
    const locker = this.locker;
    const locked = this.me?.inCity !== false || this.busy;
    const rows: HTMLElement[] = [];
    for (const item of locker?.items ?? []) {
      const def = Object.hasOwn(ITEMS, item.type) ? ITEMS[item.type] : undefined;
      // Eine Art, die dieser Client nicht kennt (neuerer Server), bleibt ohne Zeile.
      if (!def) continue;
      const row = el('li', 'menu-row');
      const label = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = this.selection.has(item.id);
      box.disabled = locked;
      box.addEventListener('change', () => {
        this.selection.toggle(item.id, box.checked);
        this.sellButton.disabled = this.selection.size === 0 || this.me?.inCity !== false;
      });
      label.append(
        box,
        textEl('span', 'menu-row-name', msg(def.nameKey)),
        textEl('span', 'menu-row-price', msg('fence.price', { price: item.price })),
      );
      row.append(label);
      rows.push(row);
    }
    this.fenceList.replaceChildren(...rows);
    this.sellButton.disabled = locked || this.selection.size === 0;
    this.sellButton.hidden = (locker?.items.length ?? 0) === 0;
    if (error) bindText(this.fenceStatus, error);
  }

  private renderShop(error: Message | null): void {
    const inventory = this.locker?.inventory ?? [];
    bindText(
      this.shopInfo,
      msg('shop.charges', {
        count: PRYBAR_CHARGE_SKU === null ? 0 : inventoryQty(inventory, PRYBAR_CHARGE_SKU),
      }),
    );
    const locked = this.me?.inCity !== false || this.busy;
    const rows: HTMLElement[] = [];
    for (const offer of this.offers) {
      const def = Object.hasOwn(SHOP_SKUS, offer.sku) ? SHOP_SKUS[offer.sku] : undefined;
      if (!def) continue;
      const owned = inventoryQty(inventory, offer.sku);
      const row = el('li', 'menu-row');
      const buy = el('button', 'menu-buy');
      buy.type = 'button';
      bindText(buy, msg('shop.buy'));
      buy.disabled = locked || owned >= offer.maxQty;
      buy.dataset.sku = offer.sku;
      buy.addEventListener('click', () => void this.buy(offer.sku));
      row.append(
        textEl('span', 'menu-row-name', msg(def.nameKey)),
        textEl('span', 'menu-row-price', msg('shop.price', { price: offer.price })),
        buy,
      );
      rows.push(row);
    }
    this.shopList.replaceChildren(...rows);
    if (error) bindText(this.shopStatus, error);
  }

  /** Was das Menü zeigt: Seitenwahl oder Countdown nach der Extraction. */
  get kind(): MenuMode['kind'] {
    return this.mode.kind;
  }

  /** Für den Browser-Test: was das Menü gerade zeigt. */
  get debug(): MenuDebug {
    return {
      visible: this.visible,
      mode: this.mode.kind,
      cash: this.me?.cash ?? null,
      inCity: this.me?.inCity ?? null,
      locker: this.locker?.items.length ?? 0,
      lockerValue: (this.locker?.items ?? []).reduce((sum, item) => sum + item.price, 0),
      period: this.locker?.period ?? null,
    };
  }

  /** Für den Browser-Test: alles im Schließfach auswählen und verkaufen (wie per Klick). */
  async sellAll(): Promise<void> {
    for (const item of this.locker?.items ?? []) this.selection.toggle(item.id, true);
    await this.sell();
  }
}
