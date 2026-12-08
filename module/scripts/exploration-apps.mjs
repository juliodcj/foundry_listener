import { MODULE_ID, getSetting, setSetting, t } from "./const.mjs";
import {
  ACTIVITIES, activityBadge, activityDescription, activityName, activityShort,
  currentActivities, isPending, playerTargets, promptPlayers, setActivities, setPending,
} from "./exploration.mjs";

const { ApplicationV2 } = foundry.applications.api;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);

function badgeHtml(slug) {
  const b = activityBadge(slug);
  return b ? `<span class="rf-ex-badge rf-ex-badge-${b.kind}">${esc(b.label)}</span>` : "";
}

/** "Patrulhar", "Sem atividade" ou "Escolhendo…", para a barra e para a janela do mestre. */
export function activityLabel(actor) {
  if (isPending(actor.id)) return { text: t("Exploration.Choosing"), state: "pending" };
  const list = currentActivities(actor);
  if (!list.length) return { text: t("Exploration.NoActivity"), state: "none" };
  return { text: list.map(a => a.name).join(" + "), state: "set" };
}

/** Base das duas janelas: HTML montado à mão, sem template. */
class ExplorationApp extends ApplicationV2 {
  expanded = null;

  async _renderHTML(context) {
    return this._html(context);
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  async _descriptionFor(slug) {
    return slug ? activityDescription(slug) : "";
  }
}

// ---- janela do mestre ---------------------------------------------------------------

export class ExplorationGM extends ExplorationApp {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-exploration-gm`,
    classes: ["rf-exploration"],
    window: { title: "RF.Exploration.GMTitle", icon: "fa-solid fa-compass", resizable: true },
    position: { width: 640, height: "auto" },
    actions: {
      expand: ExplorationGM._onExpand,
      send: ExplorationGM._onSend,
      clearAll: ExplorationGM._onClearAll,
      openPlayer: ExplorationGM._onOpenPlayer,
    },
  };

  static _onExpand(_event, target) {
    const slug = target.dataset.slug;
    this.expanded = this.expanded === slug ? null : slug;
    this.render();
  }

  static _onSend() {
    promptPlayers();
  }

  static async _onClearAll() {
    for (const { actor } of playerTargets()) {
      if (currentActivities(actor).length) await setActivities(actor, []);
    }
  }

  static _onOpenPlayer(_event, target) {
    const actor = game.actors.get(target.dataset.actorId);
    if (actor) openPicker(actor);
  }

  async _prepareContext() {
    const offered = new Set(getSetting("explorationOffered"));
    const desc = await this._descriptionFor(this.expanded);
    return {
      activities: ACTIVITIES.map(a => ({
        slug: a.slug,
        name: activityName(a.slug),
        on: offered.has(a.slug),
        open: this.expanded === a.slug,
        desc: this.expanded === a.slug ? desc : "",
      })),
      players: playerTargets().map(({ user, actor }) => ({ user, actor, label: activityLabel(actor) })),
      multi: getSetting("explorationMulti"),
      auto: getSetting("explorationAutoApply"),
    };
  }

  _html(ctx) {
    const rows = ctx.activities.map(a => `
      <li class="rf-ex-row${a.open ? " open" : ""}">
        <div class="rf-ex-line">
          <input type="checkbox" name="offered" value="${a.slug}" ${a.on ? "checked" : ""}
            aria-label="${esc(t("Exploration.Offer", { name: a.name }))}">
          <button type="button" class="rf-ex-name" data-action="expand" data-slug="${a.slug}" aria-expanded="${a.open}">
            <i class="fa-solid ${a.open ? "fa-caret-down" : "fa-caret-right"}"></i>${esc(a.name)}
          </button>
          ${badgeHtml(a.slug)}
        </div>
        ${a.open ? `<div class="rf-ex-desc">${a.desc}</div>` : ""}
      </li>`).join("");
    const players = ctx.players.length
      ? ctx.players.map(p => `
        <li>
          <button type="button" class="rf-ex-player" data-action="openPlayer" data-actor-id="${p.actor.id}">
            <span>${esc(p.actor.name)} <small>(${esc(p.user.name)})</small></span>
            <span class="rf-ex-state-${p.label.state}">${esc(p.label.text)}</span>
          </button>
        </li>`).join("")
      : `<li class="rf-ex-empty">${esc(t("Exploration.NoPlayersList"))}</li>`;
    return `
      <div class="rf-ex-gm">
        <section class="rf-ex-col">
          <h3>${esc(t("Exploration.Offered"))}</h3>
          <ul class="rf-ex-list">${rows}</ul>
        </section>
        <section class="rf-ex-side">
          <h3>${esc(t("Exploration.Rules"))}</h3>
          <label class="rf-ex-check"><input type="checkbox" name="multi" ${ctx.multi ? "checked" : ""}> ${esc(t("Exploration.Multi"))}</label>
          <label class="rf-ex-check"><input type="checkbox" name="auto" ${ctx.auto ? "checked" : ""}> ${esc(t("Exploration.AutoApply"))}</label>
          <h3>${esc(t("Exploration.Party"))}</h3>
          <ul class="rf-ex-players">${players}</ul>
        </section>
      </div>
      <footer class="rf-ex-footer">
        <button type="button" data-action="clearAll"><i class="fa-solid fa-eraser"></i> ${esc(t("Exploration.ClearAll"))}</button>
        <button type="button" data-action="send" class="rf-ex-main"><i class="fa-solid fa-paper-plane"></i> ${esc(t("Exploration.Send"))}</button>
      </footer>`;
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    this.element.querySelectorAll("input[name=offered]").forEach(input => {
      input.addEventListener("change", async () => {
        const offered = [...this.element.querySelectorAll("input[name=offered]:checked")].map(i => i.value);
        await setSetting("explorationOffered", offered);
      });
    });
    this.element.querySelector("input[name=multi]")?.addEventListener("change", ev =>
      setSetting("explorationMulti", ev.currentTarget.checked));
    this.element.querySelector("input[name=auto]")?.addEventListener("change", ev =>
      setSetting("explorationAutoApply", ev.currentTarget.checked));
  }
}

let gmApp = null;

export function openGM() {
  if (!game.user.isGM) return null;
  gmApp ??= new ExplorationGM();
  gmApp.render({ force: true });
  return gmApp;
}

/** Atualiza a janela do mestre, se aberta (alguém escolheu, abriu ou fechou a janela). */
export function refreshGM() {
  if (gmApp?.rendered) gmApp.render();
}

// ---- janela de escolha (jogador, ou o mestre por um jogador) ---------------------------

export class ExplorationPicker extends ExplorationApp {
  static DEFAULT_OPTIONS = {
    classes: ["rf-exploration", "rf-exploration-picker"],
    window: { icon: "fa-solid fa-compass" },
    position: { width: 480, height: "auto" },
    actions: {
      pick: ExplorationPicker._onPick,
      expand: ExplorationPicker._onExpand,
      none: ExplorationPicker._onNone,
      keep: ExplorationPicker._onKeep,
      confirm: ExplorationPicker._onConfirm,
    },
  };

  constructor(actor, options = {}) {
    super({ ...options, id: `${MODULE_ID}-exploration-${actor.id}` });
    this.actor = actor;
    this.draft = currentActivities(actor).map(a => a.slug).filter(Boolean);
  }

  get title() {
    return t("Exploration.PickerTitle", { name: this.actor.name });
  }

  static _onPick(_event, target) {
    const slug = target.dataset.slug;
    const on = this.draft.includes(slug);
    if (getSetting("explorationMulti")) {
      this.draft = on ? this.draft.filter(s => s !== slug) : [...this.draft, slug];
    } else {
      this.draft = on ? [] : [slug];
    }
    this.render();
  }

  static _onExpand(_event, target) {
    const slug = target.dataset.slug;
    this.expanded = this.expanded === slug ? null : slug;
    this.render();
  }

  static async _onNone() {
    await setActivities(this.actor, []);
    this.close();
  }

  static _onKeep() {
    this.close();
  }

  static async _onConfirm() {
    const before = currentActivities(this.actor).some(a => a.slug === "avoid-notice");
    await setActivities(this.actor, this.draft);
    if (!before && this.draft.includes("avoid-notice")) {
      ui.notifications.info(t("Exploration.InitiativeStealth", { name: this.actor.name }));
    }
    this.close();
  }

  async _prepareContext() {
    const offered = new Set(getSetting("explorationOffered"));
    const shown = ACTIVITIES.filter(a => offered.has(a.slug) || this.draft.includes(a.slug));
    const desc = await this._descriptionFor(this.expanded);
    return {
      multi: getSetting("explorationMulti"),
      activities: shown.map(a => ({
        slug: a.slug,
        name: activityName(a.slug),
        short: activityShort(a.slug),
        on: this.draft.includes(a.slug),
        open: this.expanded === a.slug,
        desc: this.expanded === a.slug ? desc : "",
      })),
    };
  }

  _html(ctx) {
    const rows = ctx.activities.map(a => `
      <li class="rf-ex-opt${a.on ? " on" : ""}">
        <div class="rf-ex-line">
          <button type="button" class="rf-ex-pick" data-action="pick" data-slug="${a.slug}" aria-pressed="${a.on}">
            <span class="rf-ex-mark ${ctx.multi ? "square" : "round"}"></span>
            <span class="rf-ex-text">
              <strong>${esc(a.name)}</strong>
              <span>${esc(a.short)}</span>
            </span>
          </button>
          <button type="button" class="rf-ex-arrow" data-action="expand" data-slug="${a.slug}"
            aria-expanded="${a.open}" data-tooltip="${esc(t("Exploration.FullDescription"))}"
            aria-label="${esc(t("Exploration.FullDescriptionOf", { name: a.name }))}">
            <i class="fa-solid ${a.open ? "fa-caret-up" : "fa-caret-down"}"></i>
          </button>
        </div>
        ${a.open ? `<div class="rf-ex-desc">${a.desc}</div>` : ""}
      </li>`).join("");
    return `
      <p class="rf-ex-hint">${esc(ctx.multi ? t("Exploration.HintMulti") : t("Exploration.HintOne"))}</p>
      <ul class="rf-ex-options">${rows}</ul>
      <footer class="rf-ex-footer">
        <button type="button" data-action="none">${esc(t("Exploration.PickNone"))}</button>
        <button type="button" data-action="keep">${esc(t("Exploration.Keep"))}</button>
        <button type="button" data-action="confirm" class="rf-ex-main">${esc(t("Exploration.Confirm"))}</button>
      </footer>`;
  }

  _onFirstRender(context, options) {
    super._onFirstRender?.(context, options);
    setPending(this.actor.id, true);
  }

  _onClose(options) {
    super._onClose?.(options);
    setPending(this.actor.id, false);
    pickers.delete(this.actor.id);
  }
}

const pickers = new Map();

/** Abre a janela de escolha do personagem (dono ou mestre). Se já está aberta, traz para frente. */
export function openPicker(actor) {
  if (!actor || !(actor.isOwner || game.user.isGM)) return null;
  let app = pickers.get(actor.id);
  if (!app) {
    app = new ExplorationPicker(actor);
    pickers.set(actor.id, app);
  }
  app.render({ force: true });
  return app;
}
