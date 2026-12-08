import { getSetting, setSetting, t } from "./const.mjs";
import { store } from "./speaking.mjs";
import { buildCards, trackedActorIds } from "./cards.mjs";
import { openPicker } from "./exploration-apps.mjs";

const MIN_SCALE = 0.4;
const MAX_SCALE = 2.5;
const SCALE_STEP = 0.1;
// Virar para quem fala: só conta quem falou pelo menos isso (ignora "hã" e ruído)…
const FACE_MIN_TALK_MS = 500;
// …e cada card fica pelo menos isso virado (ou desvirado) antes de mudar de novo.
const FACE_HOLD_MS = 1500;
const FACE_TICK_MS = 250;
const DEFAULT_LAYOUT = { xFrac: 0.5, yFrac: 0, scale: 1, orientation: "horizontal" };

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundScale = s => Math.round(clamp(s, MIN_SCALE, MAX_SCALE) * 100) / 100;

function validLayout(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  if (Number.isFinite(obj.xFrac)) out.xFrac = clamp(obj.xFrac, 0, 1);
  if (Number.isFinite(obj.yFrac)) out.yFrac = clamp(obj.yFrac, 0, 1);
  if (Number.isFinite(obj.scale)) out.scale = roundScale(obj.scale);
  if (obj.orientation === "horizontal" || obj.orientation === "vertical") out.orientation = obj.orientation;
  return out;
}

/**
 * A barra de retratos: um elemento HTML fixo na tela (fora do canvas, então
 * não acompanha pan/zoom do mapa). Posição e escala são de cada cliente; quem
 * nunca mexeu usa o padrão que o GM definiu.
 */
class PortraitBar {
  constructor() {
    this.el = null;
    this.cardEls = new Map(); // key → elemento do card
    this.cards = [];
    this.flipTimer = null;
    this.drag = null;
    this.tracked = new Set();
    this.combatActive = false;
    this.talk = new Map();   // key → { since, last }: quando começou a falar e quando falou por último
    this.facing = new Map(); // key → { on, at }: virado ou não, e desde quando
    this.faceTimer = null;
    this.frameIdx = new Map(); // key → quadro da animação que está na tela
  }

  // ---- ciclo de vida -------------------------------------------------------

  init() {
    this.el = document.createElement("section");
    this.el.id = "rf-bar";
    this.el.className = "rf-bar";
    this.el.setAttribute("aria-label", t("Bar.Label"));
    this.el.innerHTML = `
      <div class="rf-toolbar" role="toolbar">
        <span class="rf-status" data-tooltip=""></span>
        <button type="button" data-action="lock"><i class="fa-solid fa-lock"></i></button>
        <button type="button" data-action="collapse"><i class="fa-solid fa-chevron-up"></i></button>
        <button type="button" data-action="playersView" class="rf-gm-only"><i class="fa-solid fa-eye"></i></button>
        <span class="rf-unlocked-only">
          <button type="button" data-action="smaller" data-tooltip="${esc(t("Bar.Smaller"))}"><i class="fa-solid fa-minus"></i></button>
          <span class="rf-scale-label"></span>
          <button type="button" data-action="bigger" data-tooltip="${esc(t("Bar.Bigger"))}"><i class="fa-solid fa-plus"></i></button>
          <span class="rf-gm-only rf-gm-tools">
          <button type="button" data-action="orientation" data-tooltip="${esc(t("Bar.Orientation"))}"><i class="fa-solid fa-arrows-left-right"></i></button>
          <button type="button" data-action="compact"><i class="fa-solid fa-compress"></i></button>
          <button type="button" data-action="speakersOnly"><i class="fa-solid fa-microphone-lines"></i></button>
          </span>
          <button type="button" data-action="reset" data-tooltip="${esc(t("Bar.Reset"))}"><i class="fa-solid fa-rotate-left"></i></button>
          <button type="button" data-action="setDefault" class="rf-gm-only" data-tooltip="${esc(t("Bar.SetDefault"))}"><i class="fa-solid fa-users-viewfinder"></i></button>
          <button type="button" data-action="hide" class="rf-gm-only" data-tooltip="${esc(t("Bar.Hide"))}"><i class="fa-solid fa-rectangle-xmark"></i></button>
        </span>
      </div>
      <div class="rf-cards"></div>
      <button type="button" class="rf-collapsed-tab" data-action="collapse" data-tooltip="${esc(t("Bar.Expand"))}">
        <i class="fa-solid fa-users-rectangle"></i><span>${esc(t("Bar.Collapsed"))}</span><i class="fa-solid fa-chevron-down"></i>
      </button>
      <span class="rf-players-off-badge rf-gm-only"><i class="fa-solid fa-eye-slash"></i> ${esc(t("Bar.PlayersOffBadge"))}</span>
      <div class="rf-empty">${esc(t("Bar.Empty"))}</div>
      <div class="rf-grip" data-tooltip="${esc(t("Bar.Resize"))}"><i class="fa-solid fa-up-right-and-down-left-from-center"></i></div>
    `;
    this.cardsEl = this.el.querySelector(".rf-cards");
    this.statusEl = this.el.querySelector(".rf-status");
    this.el.classList.toggle("rf-is-gm", game.user.isGM);
    document.body.append(this.el);

    // Mestre com a barra escondida na própria tela: um ícone fixo para trazê-la de volta.
    this.restoreEl = document.createElement("button");
    this.restoreEl.type = "button";
    this.restoreEl.id = "rf-restore";
    this.restoreEl.dataset.tooltip = t("Bar.Show");
    this.restoreEl.setAttribute("aria-label", t("Bar.Show"));
    this.restoreEl.innerHTML = `<i class="fa-solid fa-users-rectangle"></i><i class="fa-solid fa-eye rf-restore-eye"></i>`;
    this.restoreEl.addEventListener("click", ev => {
      ev.preventDefault();
      this.restoreEl.blur();
      this.toggleHidden(false);
    });
    document.body.append(this.restoreEl);

    this.el.addEventListener("click", ev => this._onClick(ev));
    this.el.addEventListener("pointerdown", ev => this._onPointerDown(ev));
    this.cardsEl.addEventListener("dblclick", ev => this._onCardDblClick(ev));
    // Pontos de heroísmo: clique dá um, botão direito tira um.
    this.cardsEl.addEventListener("click", ev => this._onHeroClick(ev, +1));
    this.cardsEl.addEventListener("contextmenu", ev => this._onHeroClick(ev, -1));
    // Atividade de exploração: clique abre a janela de escolha (dono ou mestre).
    this.cardsEl.addEventListener("click", ev => this._onExploreClick(ev));
    window.addEventListener("resize", foundry.utils.debounce(() => this.applyLayout(), 100));
    // Cards aparecendo e sumindo (modo compacto, card do GM, imagens
    // carregando) mudam o tamanho: reposiciona para continuar dentro da tela.
    new ResizeObserver(() => {
      if (this.drag || this.el.classList.contains("rf-resizing")) return;
      const { xFrac, yFrac } = this.layout();
      this._place(xFrac, yFrac);
    }).observe(this.el);

    store.onChange(kind => {
      if (kind === "bridge") this.updateStatus();
      else this.updateSpeaking();
    });

    this.updateCombat();
    this.rebuild();
    this.applySettings();
    this.updateStatus();
  }

  /** Recria todos os cards (mapeamento, usuários ou fichas mudaram). */
  rebuild() {
    if (!this.el) return;
    this.cards = buildCards();
    this.tracked = trackedActorIds();
    const keep = new Set();
    for (const card of this.cards) {
      keep.add(card.key);
      let el = this.cardEls.get(card.key);
      if (!el) {
        el = document.createElement("article");
        this.cardEls.set(card.key, el);
      }
      this._renderCard(el, card);
      this.cardsEl.append(el); // append também reordena
    }
    for (const [key, el] of this.cardEls) {
      if (!keep.has(key)) {
        el.remove();
        this.cardEls.delete(key);
        this.talk.delete(key);
        this.facing.delete(key);
        this.frameIdx.delete(key);
      }
    }
    this.el.classList.toggle("rf-no-cards", this.cards.length === 0);
    this.updateSpeaking();
    this.applyLayout();
  }

  requestRebuild = foundry.utils.debounce(() => this.rebuild(), 50);

  /** Chamado quando um ator muda (HP, hero points, nível...). */
  onActorChange(actor) {
    if (actor && this.tracked.has(actor.id)) this.requestRebuild();
  }

  _renderCard(el, card) {
    el.className = "rf-card";
    el.dataset.key = card.key;
    el.dataset.userId = card.userId;
    if (card.actorId) el.dataset.actorId = card.actorId;
    else delete el.dataset.actorId;
    el.style.setProperty("--rf-color", card.color);
    const frame = (this.frameIdx.get(card.key) ?? 0) % card.frames.length;
    this.frameIdx.set(card.key, frame);
    el.classList.toggle("rf-gm", card.isGM);
    el.classList.toggle("rf-gm-auto", card.isGM && card.gmMode === "speaking");
    el.classList.toggle("rf-gm-always", card.isGM && card.gmMode === "always");
    el.classList.toggle("rf-has-open", card.frames.length > 1);
    el.classList.toggle("rf-no-discord", !card.discordId);
    el.classList.toggle("rf-facing", !!this.facing.get(card.key)?.on);

    const s = card.stats;
    const hp = s.hp ? `
      <div class="rf-hp rf-hp-${s.hp.tone}">
        <div class="rf-hp-fill" style="width:${s.hp.pct}%"></div>
        <span>${esc(t("Card.HP"))}: ${s.hp.value}/${s.hp.max}${s.hp.temp ? ` <em>+${s.hp.temp}</em>` : ""}</span>
      </div>` : "";
    const heroIcon = getSetting("heroIcon");
    const heroEdit = !!s.hero && game.user.isGM;
    const heroTip = `${t("Card.HeroPoints")}: ${s.hero?.value}/${s.hero?.max}${heroEdit ? `<br>${t("Card.HeroEdit")}` : ""}`;
    const hero = s.hero ? `
      <div class="rf-hero${heroEdit ? " rf-hero-edit" : ""}" data-tooltip="${esc(heroTip)}">
        ${s.hero.pips.map(on => heroIcon
          ? `<img class="${on ? "on" : ""}" src="${esc(heroIcon)}" alt="" draggable="false">`
          : `<i class="${on ? "on" : ""}"></i>`).join("")}
      </div>` : "";
    const ex = card.exploration;
    const explore = ex ? `
        <button type="button" class="rf-explore rf-explore-${ex.state}${ex.canEdit ? " rf-explore-edit" : ""}"
          data-tooltip="${esc(ex.tooltip)}" data-tooltip-direction="DOWN" aria-label="${esc(t("Exploration.CardLabel", { text: ex.text }))}">
          <i class="fa-solid fa-compass"></i><span>${esc(ex.text)}</span>
        </button>` : "";
    const sub = [
      s.level !== undefined ? `${t("Card.Level")} ${s.level}` : "",
      s.className ?? "",
    ].filter(Boolean).join(" - ");

    el.innerHTML = `
      <div class="rf-portrait">
        ${card.frames.map((src, i) => `<img class="rf-img rf-frame${i === 0 ? " rf-closed" : ""}${i === frame ? " rf-on" : ""}" src="${esc(src)}" alt="" draggable="false">`).join("")}
      </div>
      <div class="rf-plate">
        <span class="rf-name">${esc(card.name)}</span>
        <div class="rf-player-row">
          <span class="rf-player">${esc(card.player)}</span>
          ${sub ? `<span class="rf-sub">${esc(sub)}</span>` : ""}
        </div>
        ${hp || hero ? `<div class="rf-stats-row">${hp}${hero}</div>` : ""}
        ${explore}
      </div>
    `;
  }

  // ---- fala ------------------------------------------------------------------

  updateSpeaking() {
    if (!this.el) return;
    const paused = this.combatActive && getSetting("combatMode") === "pause";
    let any = false;
    let anyFlip = false;
    const now = Date.now();
    for (const card of this.cards) {
      const el = this.cardEls.get(card.key);
      if (!el) continue;
      const speaking = !paused && store.isSpeaking(card.discordId);
      const was = el.classList.contains("rf-speaking");
      el.classList.toggle("rf-speaking", speaking);
      this._trackTalk(card.key, speaking, now);
      const animated = card.frames.length > 1;
      // Começou a falar: já pula para o 2º quadro. Parou: volta para a arte 1.
      if (animated && speaking && !was) this._showFrame(card.key, 1);
      else if (!speaking) this._showFrame(card.key, 0);
      if (speaking) {
        any = true;
        if (animated) anyFlip = true;
      }
    }
    this.el.classList.toggle("rf-idle", !any);
    this._setFlipping(anyFlip);
    this.updateFacing();
  }

  // ---- virar para quem fala ------------------------------------------------------

  _trackTalk(key, speaking, now) {
    let talk = this.talk.get(key);
    if (!talk) this.talk.set(key, talk = { since: null, last: 0 });
    if (speaking) {
      talk.since ??= now;
    } else if (talk.since !== null) {
      if (now - talk.since >= FACE_MIN_TALK_MS) talk.last = now;
      talk.since = null;
    }
  }

  /** Última vez que o card "falou de verdade" (agora, se ainda está falando há tempo suficiente). */
  _talkedAt(key, now) {
    const talk = this.talk.get(key);
    if (!talk) return 0;
    if (talk.since !== null && now - talk.since >= FACE_MIN_TALK_MS) return now;
    return talk.last;
  }

  /**
   * Regra: entre as duas pessoas que falaram por último dentro da janela de
   * conversa, vira a que está olhando para o lado de fora. Com as artes
   * olhando para a direita, o card mais à direita espelha e passa a olhar
   * para a esquerda (para o outro); com as artes olhando para a esquerda, o
   * card mais à esquerda. Só na barra horizontal. O mestre fica de fora:
   * não vira e não conta como alguém com quem se conversa.
   */
  updateFacing() {
    if (!this.el) return;
    const mode = getSetting("faceSpeaker");
    const enabled = mode === "right" || mode === "left";
    const now = Date.now();
    const want = new Set();
    if (enabled && this.layout().orientation !== "vertical") {
      const windowMs = clamp(Number(getSetting("faceWindow")) || 6, 1, 30) * 1000;
      const recent = this.cards
        .map((card, i) => ({ key: card.key, i, gm: card.isGM, at: this._talkedAt(card.key, now) }))
        .filter(r => !r.gm && r.at && now - r.at <= windowMs && this.cardEls.get(r.key)?.getClientRects().length)
        .sort((a, b) => b.at - a.at)
        .slice(0, 2);
      if (recent.length === 2) {
        const [left, right] = recent.sort((a, b) => a.i - b.i);
        want.add(mode === "right" ? right.key : left.key);
      }
    }
    for (const card of this.cards) {
      const el = this.cardEls.get(card.key);
      if (!el) continue;
      const state = this.facing.get(card.key) ?? { on: false, at: 0 };
      const on = want.has(card.key);
      if (on === state.on) continue;
      // Desligado: desvira na hora. Ligado: espera o tempo mínimo para não ficar piscando.
      if (enabled && now - state.at < FACE_HOLD_MS) continue;
      this.facing.set(card.key, { on, at: now });
      el.classList.toggle("rf-facing", on);
    }
    // A janela de conversa acaba sem nenhum evento de fala: confere de tempos em tempos.
    if (enabled && !this.faceTimer) this.faceTimer = setInterval(() => this.updateFacing(), FACE_TICK_MS);
    else if (!enabled && this.faceTimer) {
      clearInterval(this.faceTimer);
      this.faceTimer = null;
    }
  }

  /** Mostra só o quadro `idx` da animação do card (em loop pelo número de artes). */
  _showFrame(key, idx) {
    const el = this.cardEls.get(key);
    if (!el) return;
    const imgs = el.querySelectorAll(".rf-frame");
    if (!imgs.length) return;
    idx %= imgs.length;
    if (this.frameIdx.get(key) === idx && imgs[idx].classList.contains("rf-on")) return;
    this.frameIdx.set(key, idx);
    imgs.forEach((img, i) => img.classList.toggle("rf-on", i === idx));
  }

  /** Cada card que está falando avança um quadro, como um gif. */
  _stepFrames() {
    for (const card of this.cards) {
      if (card.frames.length < 2) continue;
      if (!this.cardEls.get(card.key)?.classList.contains("rf-speaking")) continue;
      this._showFrame(card.key, (this.frameIdx.get(card.key) ?? 0) + 1);
    }
  }

  _setFlipping(on) {
    if (on && !this.flipTimer) {
      const ms = clamp(Number(getSetting("flipMs")) || 150, 50, 1000);
      this.flipTimer = setInterval(() => this._stepFrames(), ms);
    } else if (!on && this.flipTimer) {
      clearInterval(this.flipTimer);
      this.flipTimer = null;
    }
  }

  restartFlip() {
    this._setFlipping(false);
    this.updateSpeaking();
  }

  // ---- combate ---------------------------------------------------------------

  updateCombat() {
    this.combatActive = !!game.combat?.started;
    if (!this.el) return;
    this.applySettings();
    this.updateSpeaking();
  }

  // ---- configurações do cliente -----------------------------------------------

  applySettings() {
    if (!this.el) return;
    const hiddenByCombat = this.combatActive && getSetting("combatMode") === "hide";
    const locked = getSetting("locked");
    // "compact" guardava o antigo modo compacto, que virou "só quem fala".
    const speakersOnly = getSetting("compact");
    const slim = getSetting("slim");
    // O mestre pode esconder a barra de todos os jogadores (ele continua vendo).
    const hiddenForPlayers = getSetting("hiddenForPlayers");
    const hiddenByGm = hiddenForPlayers && !game.user.isGM;
    const collapsed = getSetting("collapsed");
    // Jogadores não escondem a própria barra (só recolhem): quem esconde é o mestre.
    const hiddenHere = getSetting("hidden") && game.user.isGM;
    this.el.classList.toggle("rf-hidden", hiddenHere || hiddenByCombat || hiddenByGm);
    this.restoreEl.classList.toggle("rf-show", game.user.isGM && hiddenHere);
    this.el.classList.toggle("rf-players-off", hiddenForPlayers);
    this.el.classList.toggle("rf-collapsed", collapsed);
    this.el.classList.toggle("rf-locked", locked);
    this.el.classList.toggle("rf-unlocked", !locked);
    this.el.classList.toggle("rf-speakers-only", speakersOnly);
    this.el.classList.toggle("rf-slim", slim);
    this.el.classList.toggle("rf-fade-silent", getSetting("fadeSilent"));
    this.el.classList.toggle("rf-no-glow", !getSetting("speakingGlow"));
    const style = getSetting("portraitStyle");
    const framed = style === "frame" || style === "frameBg";
    this.el.classList.toggle("rf-style-cutout", !framed);
    this.el.classList.toggle("rf-style-frame", framed);
    this.el.classList.toggle("rf-style-frame-bg", style === "frameBg");
    const single = getSetting("singleArtAnimation");
    for (const mode of ["pulse", "bounce", "none"]) this.el.classList.toggle(`rf-single-${mode}`, single === mode);
    this.el.style.setProperty("--rf-plate-scale", clamp(Number(getSetting("plateScale")) || 1, 0.6, 2));
    this.el.style.setProperty("--rf-frame-zoom", clamp(Number(getSetting("frameZoom")) || 1, 1, 3));
    this.el.style.setProperty("--rf-art-scale", clamp(Number(getSetting("artScale")) || 1, 0.5, 2));
    this.el.style.setProperty("--rf-idle-opacity", clamp(Number(getSetting("idleOpacity")), 0, 1));

    const lockBtn = this.el.querySelector('[data-action="lock"]');
    lockBtn.innerHTML = `<i class="fa-solid ${locked ? "fa-lock" : "fa-lock-open"}"></i>`;
    lockBtn.dataset.tooltip = locked ? t("Bar.Unlock") : t("Bar.Lock");
    lockBtn.classList.toggle("active", !locked);
    const collapseBtn = this.el.querySelector('.rf-toolbar [data-action="collapse"]');
    collapseBtn.innerHTML = `<i class="fa-solid ${collapsed ? "fa-chevron-down" : "fa-chevron-up"}"></i>`;
    collapseBtn.dataset.tooltip = collapsed ? t("Bar.Expand") : t("Bar.Collapse");
    const eyeBtn = this.el.querySelector('[data-action="playersView"]');
    eyeBtn.innerHTML = `<i class="fa-solid ${hiddenForPlayers ? "fa-eye-slash" : "fa-eye"}"></i>`;
    eyeBtn.dataset.tooltip = hiddenForPlayers ? t("Bar.PlayersShow") : t("Bar.PlayersHide");
    eyeBtn.classList.toggle("active", hiddenForPlayers);
    const compactBtn = this.el.querySelector('[data-action="compact"]');
    compactBtn.dataset.tooltip = slim ? t("Bar.CompactOff") : t("Bar.CompactOn");
    compactBtn.classList.toggle("active", slim);
    const speakersBtn = this.el.querySelector('[data-action="speakersOnly"]');
    speakersBtn.dataset.tooltip = speakersOnly ? t("Bar.SpeakersOnlyOff") : t("Bar.SpeakersOnlyOn");
    speakersBtn.classList.toggle("active", speakersOnly);
    this.applyLayout();
  }

  /** Layout em uso: padrão do GM, com o que este cliente mudou por cima. */
  layout() {
    const base = { ...DEFAULT_LAYOUT, ...validLayout(getSetting("defaultLayout")) };
    const own = validLayout(getSetting("layout"));
    if (game.user.isGM) return { ...base, ...own };
    // Jogadores: posição e tamanho são deles; a orientação segue o mestre.
    for (const key of ["xFrac", "yFrac", "scale"]) if (key in own) base[key] = own[key];
    return base;
  }

  applyLayout(layout = this.layout()) {
    if (!this.el) return;
    this.el.style.setProperty("--rf-scale", layout.scale);
    this.el.classList.toggle("rf-vertical", layout.orientation === "vertical");
    this.el.classList.toggle("rf-horizontal", layout.orientation !== "vertical");
    this.el.querySelector(".rf-scale-label").textContent = `${Math.round(layout.scale * 100)}%`;
    const orientBtn = this.el.querySelector('[data-action="orientation"] i');
    orientBtn.className = `fa-solid ${layout.orientation === "vertical" ? "fa-arrows-up-down" : "fa-arrows-left-right"}`;
    this._place(layout.xFrac, layout.yFrac);
  }

  /**
   * A posição é guardada como fração do espaço livre (0 = encostado à
   * esquerda/topo, 1 = à direita/embaixo). Assim a barra continua dentro da
   * tela em qualquer resolução.
   */
  _place(xFrac, yFrac) {
    const rect = this.el.getBoundingClientRect();
    // Escondida (display: none) não tem tamanho; reposiciona quando voltar.
    if (!rect.width && !rect.height) return;
    const freeX = Math.max(0, window.innerWidth - rect.width);
    const freeY = Math.max(0, window.innerHeight - rect.height);
    const left = Math.round(freeX * clamp(xFrac, 0, 1));
    const top = Math.round(freeY * clamp(yFrac, 0, 1));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
    // O ícone de mostrar fica onde a barra estava.
    this.restoreEl.style.left = `${clamp(left, 4, window.innerWidth - 44)}px`;
    this.restoreEl.style.top = `${clamp(top, 4, window.innerHeight - 44)}px`;
    this._placeToolbar(top, rect.height);
  }

  /** Barra de ferramentas acima da barra; se não couber, embaixo; senão, por dentro. */
  _placeToolbar(top, height) {
    const room = 30;
    const above = top >= room;
    const below = !above && window.innerHeight - (top + height) >= room;
    this.el.classList.toggle("rf-toolbar-below", below);
    this.el.classList.toggle("rf-toolbar-inside", !above && !below);
  }

  _fracFromPosition(left, top) {
    const rect = this.el.getBoundingClientRect();
    const freeX = Math.max(1, window.innerWidth - rect.width);
    const freeY = Math.max(1, window.innerHeight - rect.height);
    return { xFrac: clamp(left / freeX, 0, 1), yFrac: clamp(top / freeY, 0, 1) };
  }

  async saveOwnLayout(changes) {
    const own = { ...validLayout(getSetting("layout")), ...changes };
    await setSetting("layout", own);
    // Tamanho e orientação do mestre valem para todos os jogadores.
    if (!game.user.isGM) return;
    const shared = validLayout({ scale: changes.scale, orientation: changes.orientation });
    if (Object.keys(shared).length) {
      await setSetting("defaultLayout", { ...validLayout(getSetting("defaultLayout")), ...shared });
    }
  }

  async resetPosition() {
    await setSetting("layout", {});
    ui.notifications.info(t("Bar.ResetDone"));
  }

  /** Perdeu a barra: mostra, abre (sem recolher) e volta à posição padrão. */
  async restoreBar() {
    await setSetting("hidden", false);
    await setSetting("collapsed", false);
    await setSetting("layout", {});
    ui.notifications.info(t("Bar.Restored"));
    this._explainStillHidden();
  }

  async toggleHidden(force) {
    // Jogadores não escondem a barra: o botão e o atalho recolhem.
    if (!game.user.isGM) {
      const collapsed = force ?? !getSetting("collapsed");
      await setSetting("collapsed", collapsed);
      if (!collapsed) this._explainStillHidden();
      return;
    }
    const hidden = force ?? !getSetting("hidden");
    await setSetting("hidden", hidden);
    if (hidden) ui.notifications.info(t(game.user.isGM ? "Bar.HiddenHintGm" : "Bar.HiddenHint"));
    else this._explainStillHidden();
  }

  /** Avisa quando a barra continua escondida por algo que este cliente não controla. */
  _explainStillHidden() {
    if (getSetting("hiddenForPlayers") && !game.user.isGM) ui.notifications.info(t("Bar.HiddenByGm"));
    else if (this.combatActive && getSetting("combatMode") === "hide") ui.notifications.info(t("Bar.HiddenByCombat"));
  }

  /** Mestre: esconde ou mostra a barra para todos os jogadores. */
  async togglePlayersView() {
    if (!game.user.isGM) return;
    const off = !getSetting("hiddenForPlayers");
    await setSetting("hiddenForPlayers", off);
    ui.notifications.info(off ? t("Bar.PlayersHidden") : t("Bar.PlayersShown"));
  }

  async changeScale(delta) {
    const scale = roundScale(this.layout().scale + delta);
    await this.saveOwnLayout({ scale });
  }

  // ---- status da ponte (só GM) ----------------------------------------------

  updateStatus() {
    if (!this.statusEl) return;
    const ok = store.bridgeConnected;
    this.statusEl.classList.toggle("ok", ok);
    let tip = ok ? t("Bridge.Connected") : t("Bridge.Disconnected");
    if (ok && store.channel) tip += ` · ${store.channel.name}`;
    this.statusEl.dataset.tooltip = tip;
  }

  // ---- interação ------------------------------------------------------------

  async _onClick(ev) {
    const btn = ev.target.closest("button[data-action]");
    if (!btn) return;
    ev.preventDefault();
    btn.blur();
    const layout = this.layout();
    // Jogadores só travam, recolhem, mudam o tamanho e voltam ao padrão; o resto é do mestre.
    if (!game.user.isGM && !["lock", "collapse", "reset", "smaller", "bigger"].includes(btn.dataset.action)) return;
    switch (btn.dataset.action) {
      case "lock":
        await setSetting("locked", !getSetting("locked"));
        break;
      case "smaller":
        await this.changeScale(-SCALE_STEP);
        break;
      case "bigger":
        await this.changeScale(SCALE_STEP);
        break;
      case "orientation":
        await this.saveOwnLayout({ orientation: layout.orientation === "vertical" ? "horizontal" : "vertical" });
        break;
      case "compact":
        await setSetting("slim", !getSetting("slim"));
        break;
      case "speakersOnly":
        await setSetting("compact", !getSetting("compact"));
        break;
      case "reset":
        await this.resetPosition();
        break;
      case "collapse":
        await setSetting("collapsed", !getSetting("collapsed"));
        break;
      case "playersView":
        await this.togglePlayersView();
        break;
      case "hide":
        await this.toggleHidden(true);
        break;
      case "setDefault":
        if (!game.user.isGM) return;
        await setSetting("defaultLayout", layout);
        ui.notifications.info(t("Bar.DefaultSaved"));
        break;
    }
  }

  /** Clique no ponto de heroísmo: +1; botão direito: −1. Só o mestre. */
  async _onHeroClick(ev, delta) {
    const heroEl = ev.target.closest(".rf-hero.rf-hero-edit");
    if (!heroEl) return;
    ev.preventDefault();
    ev.stopPropagation();
    const actor = game.actors.get(heroEl.closest(".rf-card")?.dataset.actorId);
    const hero = actor?.system?.resources?.heroPoints;
    if (!hero || !game.user.isGM) return;
    const max = Number(hero.max) || 3;
    const value = Math.min(max, Math.max(0, (Number(hero.value) || 0) + delta));
    if (value === hero.value) return;
    await actor.update({ "system.resources.heroPoints.value": value });
  }

  _onExploreClick(ev) {
    const btn = ev.target.closest(".rf-explore");
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    btn.blur();
    if (!btn.classList.contains("rf-explore-edit")) return;
    const actor = game.actors.get(btn.closest(".rf-card")?.dataset.actorId);
    if (actor) openPicker(actor);
  }

  _onCardDblClick(ev) {
    if (ev.target.closest(".rf-hero.rf-hero-edit, .rf-explore")) return;
    const actorId = ev.target.closest(".rf-card")?.dataset.actorId;
    const actor = actorId ? game.actors.get(actorId) : null;
    if (actor?.testUserPermission(game.user, "OBSERVER")) actor.sheet.render(true);
  }

  _onPointerDown(ev) {
    if (ev.button !== 0) return;
    const grip = ev.target.closest(".rf-grip");
    const locked = getSetting("locked");
    if (grip && !locked) return this._startResize(ev);
    if (ev.target.closest("button, .rf-hero-edit")) return;
    // Destravada: arrasta por qualquer parte. Travada: só com Alt.
    if (locked && !ev.altKey) return;
    this._startDrag(ev);
  }

  _startDrag(ev) {
    ev.preventDefault();
    const rect = this.el.getBoundingClientRect();
    this.drag = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top, moved: false };
    this.el.classList.add("rf-dragging");
    this.el.setPointerCapture(ev.pointerId);
    const move = e => {
      const r = this.el.getBoundingClientRect();
      const left = clamp(e.clientX - this.drag.dx, 0, Math.max(0, window.innerWidth - r.width));
      const top = clamp(e.clientY - this.drag.dy, 0, Math.max(0, window.innerHeight - r.height));
      this.el.style.left = `${left}px`;
      this.el.style.top = `${top}px`;
      this._placeToolbar(top, r.height);
      this.drag.moved = true;
    };
    const up = async e => {
      this.el.removeEventListener("pointermove", move);
      this.el.removeEventListener("pointerup", up);
      this.el.removeEventListener("pointercancel", up);
      this.el.releasePointerCapture(e.pointerId);
      this.el.classList.remove("rf-dragging");
      const moved = this.drag?.moved;
      this.drag = null;
      if (!moved) return;
      const { xFrac, yFrac } = this._fracFromPosition(parseFloat(this.el.style.left), parseFloat(this.el.style.top));
      await this.saveOwnLayout({ xFrac, yFrac });
    };
    this.el.addEventListener("pointermove", move);
    this.el.addEventListener("pointerup", up);
    this.el.addEventListener("pointercancel", up);
  }

  _startResize(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const startScale = this.layout().scale;
    const rect = this.el.getBoundingClientRect();
    const startLeft = rect.left;
    const startTop = rect.top;
    const base = Math.max(rect.width, rect.height, 1);
    const startX = ev.clientX;
    const startY = ev.clientY;
    const grip = ev.target.closest(".rf-grip");
    grip.setPointerCapture(ev.pointerId);
    this.el.classList.add("rf-resizing");
    let scale = startScale;
    const move = e => {
      const delta = Math.max(e.clientX - startX, e.clientY - startY);
      scale = roundScale(startScale * (base + delta) / base);
      this.el.style.setProperty("--rf-scale", scale);
      this.el.querySelector(".rf-scale-label").textContent = `${Math.round(scale * 100)}%`;
      // Mantém o canto de cima à esquerda parado enquanto redimensiona.
      this.el.style.left = `${startLeft}px`;
      this.el.style.top = `${startTop}px`;
    };
    const up = async e => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      grip.releasePointerCapture(e.pointerId);
      this.el.classList.remove("rf-resizing");
      const { xFrac, yFrac } = this._fracFromPosition(startLeft, startTop);
      await this.saveOwnLayout({ scale, xFrac, yFrac });
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  }
}

export const bar = new PortraitBar();

