import { MODULE_ID, getSetting, t } from "./const.mjs";
import { emit } from "./socket.mjs";
import { actorForUser } from "./cards.mjs";
import { openPicker } from "./exploration-apps.mjs";

/*
 * Atividades de exploração do PF2e.
 *
 * A escolha fica no campo nativo do sistema, actor.system.exploration (lista
 * de IDs dos itens de ação na ficha), o mesmo que a ficha do personagem, a
 * ficha do Grupo e a macro de Procurar/Investigar do PF2e Workbench leem.
 * Se a ação não estiver na ficha, ela é copiada do compêndio do sistema.
 */

const PACK = "pf2e.actionspf2e";

/** As 13 atividades de exploração básicas, na ordem em que aparecem. */
export const ACTIVITIES = [
  { slug: "avoid-notice", id: "IE2nThCmoyhQA0Jn", auto: true },
  { slug: "defend", id: "cYtYKa1gDEl7y2N0", auto: true },
  { slug: "scout", id: "kV3XM0YJeS2KCSOb", auto: true },
  { slug: "search", id: "TiNDYUGlMmxzxBYU", workbench: true },
  { slug: "investigate", id: "EwgTZBWsc8qKaViP", workbench: true },
  { slug: "detect-magic", id: "Yb0C1uLzeHrVLl7a" },
  { slug: "follow-the-expert", id: "tfa4Sh7wcxCEqL29" },
  { slug: "hustle", id: "JuqmIAnkL9hVGai8" },
  { slug: "repeat-a-spell", id: "OQaFzDtVEOMWizJJ" },
  { slug: "sustain-an-effect", id: "UqUDWO0TuSzEAKpw" },
  { slug: "refocus", id: "OSefkMgojBLqmRDh" },
  { slug: "research", id: "t5nBkpjroaq7QBGK" },
  { slug: "compose-missive", id: "yM20ZnvmNxu9qMDV" },
].map(a => ({ ...a, uuid: `Compendium.${PACK}.Item.${a.id}` }));

export const DEFAULT_OFFERED = ACTIVITIES.slice(0, 9).map(a => a.slug);

const BY_SLUG = new Map(ACTIVITIES.map(a => [a.slug, a]));
const BY_UUID = new Map(ACTIVITIES.map(a => [a.uuid, a]));

/** Efeito: Patrulhar (+1 de bônus de circunstância na iniciativa, some depois da rolagem). */
const SCOUT_EFFECT = "Compendium.pf2e.other-effects.Item.EMqGwUi3VMhCjTlF";
/** Efeito: Erguer um Escudo. */
const SHIELD_EFFECT = "Compendium.pf2e.equipment-effects.Item.2YgXoHvJfrDHucMr";

const WORKBENCH = "xdy-pf2e-workbench";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);

export const isPf2e = () => game.system.id === "pf2e";
const workbenchActive = () => !!game.modules.get(WORKBENCH)?.active;
const isActiveGM = () => game.user.isGM && game.users.activeGM?.id === game.user.id;

// ---- textos -------------------------------------------------------------------

export function activityName(slug) {
  return t(`Exploration.Names.${slug}`);
}

export function activityShort(slug) {
  return t(`Exploration.Short.${slug}`);
}

/** O que o módulo faz sozinho com a atividade (vazio se nada). */
export function activityMechanic(slug) {
  const a = BY_SLUG.get(slug);
  if (a?.auto) return t(`Exploration.Mech.${slug}`);
  if (a?.workbench && workbenchActive()) return t("Exploration.Mech.workbench");
  return "";
}

export function activityBadge(slug) {
  const a = BY_SLUG.get(slug);
  if (a?.auto) return { label: t("Exploration.BadgeAuto"), kind: "auto" };
  if (a?.workbench && workbenchActive()) return { label: "Workbench", kind: "workbench" };
  return null;
}

const descCache = new Map();

/**
 * Descrição completa (HTML) da atividade. Em português vem da tradução do
 * módulo; nos outros idiomas, do item do compêndio do sistema.
 */
export async function activityDescription(slug) {
  const lang = game.i18n.lang;
  const key = `${lang}:${slug}`;
  if (descCache.has(key)) return descCache.get(key);
  let html = "";
  const own = `RF.Exploration.Full.${slug}`;
  if (game.i18n.has(own, false)) {
    html = game.i18n.localize(own).split("\n").map(p => `<p>${esc(p)}</p>`).join("");
  } else {
    const doc = await fromUuid(BY_SLUG.get(slug)?.uuid ?? "").catch(() => null);
    const raw = doc?.system?.description?.value ?? "";
    const TE = foundry.applications?.ux?.TextEditor?.implementation ?? globalThis.TextEditor;
    html = raw ? await TE.enrichHTML(raw, { async: true }) : "";
  }
  descCache.set(key, html);
  return html;
}

// ---- ler e gravar na ficha ----------------------------------------------------------

/** Qual das 13 atividades este item é (pelo compêndio de origem ou pelo slug). */
export function slugOfItem(item) {
  const src = item?.sourceId ?? item?._stats?.compendiumSource ?? item?.flags?.core?.sourceId;
  if (src && BY_UUID.has(src)) return BY_UUID.get(src).slug;
  const slug = item?.system?.slug || item?.slug;
  return BY_SLUG.has(slug) ? slug : null;
}

/** Atividades marcadas na ficha: [{ slug, name, itemId }]. slug é null para outras ações. */
export function currentActivities(actor) {
  const ids = actor?.system?.exploration ?? [];
  return ids.map(id => actor.items.get(id)).filter(Boolean).map(item => {
    const slug = slugOfItem(item);
    return { slug, itemId: item.id, name: slug ? activityName(slug) : item.name };
  });
}

export function hasActivity(actor, slug) {
  return currentActivities(actor).some(a => a.slug === slug);
}

/**
 * Troca as atividades do personagem. Copia do compêndio as que faltam na
 * ficha e acerta a iniciativa: Evitar ser Percebido rola Furtividade; ao
 * sair dela, volta para o que estava antes.
 */
export async function setActivities(actor, slugs) {
  if (!actor?.isOwner) return;
  slugs = [...new Set(slugs)].filter(s => BY_SLUG.has(s));
  const found = new Map();
  for (const item of actor.items) {
    if (item.type !== "action") continue;
    const slug = slugOfItem(item);
    if (slug && slugs.includes(slug) && !found.has(slug)) found.set(slug, item.id);
  }
  const missing = slugs.filter(s => !found.has(s));
  if (missing.length) {
    const sources = [];
    for (const slug of missing) {
      const doc = await fromUuid(BY_SLUG.get(slug).uuid).catch(() => null);
      if (doc) sources.push(game.items.fromCompendium(doc));
    }
    const created = sources.length ? await actor.createEmbeddedDocuments("Item", sources) : [];
    for (const item of created) {
      const slug = slugOfItem(item);
      if (slug) found.set(slug, item.id);
    }
  }

  const update = { "system.exploration": slugs.map(s => found.get(s)).filter(Boolean) };
  const stat = actor.system.initiative?.statistic || "perception";
  const before = actor.getFlag(MODULE_ID, "initiativeBefore");
  if (slugs.includes("avoid-notice")) {
    if (stat !== "stealth") {
      update["system.initiative.statistic"] = "stealth";
      update[`flags.${MODULE_ID}.initiativeBefore`] = stat;
    }
  } else if (before !== undefined) {
    if (stat === "stealth") update["system.initiative.statistic"] = before;
    update[`flags.${MODULE_ID}.-=initiativeBefore`] = null;
  }
  await actor.update(update);
}

// ---- quem está escolhendo ------------------------------------------------------------

const pending = new Set();

export function isPending(actorId) {
  return pending.has(actorId);
}

/** Marca que a janela de escolha está aberta para o personagem (todos veem "Escolhendo…"). */
export function setPending(actorId, on, { broadcast = true } = {}) {
  if (!actorId || on === pending.has(actorId)) return;
  if (on) pending.add(actorId);
  else pending.delete(actorId);
  if (broadcast) emit({ type: "explorationPending", actorId, pending: on });
  Hooks.callAll(`${MODULE_ID}.explorationChanged`);
}

/** Mensagem do socket: só o dono do personagem ou um mestre podem mudar. */
export function onPendingMessage(data) {
  const user = game.users.get(data.from);
  const actor = game.actors.get(data.actorId);
  if (!user || !actor) return;
  if (!user.isGM && !actor.testUserPermission(user, "OWNER")) return;
  setPending(actor.id, !!data.pending, { broadcast: false });
}

// ---- pedir a escolha aos jogadores ----------------------------------------------------

/** Jogadores (não mestres) que têm personagem na barra. */
export function playerTargets() {
  const out = [];
  for (const user of game.users) {
    if (user.isGM) continue;
    const actor = actorForUser(user);
    if (actor?.type === "character") out.push({ user, actor });
  }
  return out;
}

export function promptPlayers() {
  if (!game.user.isGM) return;
  const targets = playerTargets().filter(x => x.user.active);
  if (!targets.length) {
    ui.notifications.warn(t("Exploration.NoPlayers"));
    return;
  }
  emit({ type: "explorationPrompt", userIds: targets.map(x => x.user.id) });
  ui.notifications.info(t("Exploration.Sent", { n: targets.length }));
}

export function onPrompt(data) {
  if (!Array.isArray(data.userIds) || !data.userIds.includes(game.user.id)) return;
  const actor = actorForUser(game.user);
  if (actor?.isOwner) openPicker(actor);
}

// ---- efeitos no combate -----------------------------------------------------------------

/** Membros do grupo: a ficha do Grupo do PF2e, ou os personagens dos jogadores. */
function partyMembers() {
  const party = game.actors.party?.members;
  if (party?.length) return party;
  return game.actors.filter(a => a.type === "character" && a.hasPlayerOwner);
}

function hasEffect(actor, uuid) {
  return actor.itemTypes?.effect?.some(e => (e.sourceId ?? e._stats?.compendiumSource) === uuid);
}

async function addEffect(actor, uuid) {
  if (!actor || hasEffect(actor, uuid)) return false;
  const doc = await fromUuid(uuid).catch(() => null);
  if (!doc) return false;
  await actor.createEmbeddedDocuments("Item", [game.items.fromCompendium(doc)]);
  return true;
}

function chat(content, { gmOnly = false } = {}) {
  return ChatMessage.create({
    content,
    speaker: { alias: t("Exploration.ChatSpeaker") },
    whisper: gmOnly ? game.users.filter(u => u.isGM).map(u => u.id) : [],
  });
}

function partyCombatants(combat) {
  return (combat?.combatants ?? []).filter(c => c.actor?.alliance === "party");
}

/**
 * Patrulhar: se alguém do grupo está patrulhando, todos do grupo no combate
 * (ou o grupo todo, sem combate) recebem o Efeito: Patrulhar.
 */
export async function applyScout(combat = game.combat, { quiet = false } = {}) {
  const scouts = partyMembers().filter(a => hasActivity(a, "scout"));
  if (!scouts.length) {
    if (!quiet) ui.notifications.info(t("Exploration.NoScout"));
    return [];
  }
  const actors = combat ? partyCombatants(combat).map(c => c.actor) : partyMembers();
  const got = [];
  for (const actor of new Set(actors)) if (await addEffect(actor, SCOUT_EFFECT)) got.push(actor.name);
  if (got.length) {
    await chat(`<p>${esc(t("Exploration.ChatScout", { scouts: scouts.map(a => a.name).join(", ") }))}</p>
      <p>${esc(got.join(", "))}</p>`);
  }
  return got;
}

/** Defender: quem está defendendo e tem escudo empunhado entra com o escudo erguido. */
export async function applyDefend(combat = game.combat) {
  const actors = combat ? partyCombatants(combat).map(c => c.actor) : partyMembers();
  const raised = [];
  const noShield = [];
  for (const actor of new Set(actors)) {
    if (!hasActivity(actor, "defend")) continue;
    const shield = actor.heldShield;
    if (!shield || shield.isBroken || shield.isDestroyed) {
      noShield.push(actor.name);
      continue;
    }
    if (await addEffect(actor, SHIELD_EFFECT)) raised.push(actor.name);
  }
  const lines = [
    ...raised.map(n => t("Exploration.ChatDefend", { name: n })),
    ...noShield.map(n => t("Exploration.ChatDefendNoShield", { name: n })),
  ];
  if (lines.length) await chat(lines.map(l => `<p>${esc(l)}</p>`).join(""));
  return raised;
}

const DEGREE = ["critFail", "fail", "success", "critSuccess"];

function degreeOf(total, dc) {
  if (total >= dc + 10) return 3;
  if (total >= dc) return 2;
  if (total <= dc - 10) return 0;
  return 1;
}

/**
 * Evitar ser Percebido: compara a iniciativa (rolada com Furtividade) com a
 * CD de Percepção de cada inimigo, como no Esgueirar. Sucesso: Indetectado;
 * falha: Escondido; falha crítica: Observado. Aplica na ficha a condição do
 * pior resultado (a condição vale contra todos) e manda a tabela só ao mestre.
 */
export async function applyAvoidNotice(combat = game.combat, { only = null } = {}) {
  if (!combat) {
    ui.notifications.warn(t("Exploration.NoCombat"));
    return;
  }
  const enemies = combat.combatants.filter(c => c.actor && c.actor.alliance === "opposition" && !c.defeated
    && Number.isFinite(c.actor.perception?.dc?.value));
  const blocks = [];
  for (const c of combat.combatants) {
    const actor = c.actor;
    if (only && c.id !== only) continue;
    if (!actor || !hasActivity(actor, "avoid-notice")) continue;
    if (!Number.isFinite(c.initiative)) {
      blocks.push(`<p><strong>${esc(c.name)}</strong>: ${esc(t("Exploration.AvoidNoRoll"))}</p>`);
      continue;
    }
    if (!enemies.length) {
      blocks.push(`<p><strong>${esc(c.name)}</strong>: ${esc(t("Exploration.AvoidNoEnemies"))}</p>`);
      continue;
    }
    let worst = 3;
    const rows = enemies.map(e => {
      const dc = e.actor.perception.dc.value;
      const d = degreeOf(c.initiative, dc);
      worst = Math.min(worst, d);
      return `<tr><td>${esc(e.name)}</td><td>${dc}</td><td>${esc(t(`Exploration.Degree.${DEGREE[d]}`))}</td></tr>`;
    }).join("");
    const condition = worst >= 2 ? "undetected" : worst === 1 ? "hidden" : null;
    if (condition && !actor.hasCondition?.(condition)) await actor.increaseCondition?.(condition);
    const stat = actor.system.initiative?.statistic;
    blocks.push(`
      <p><strong>${esc(c.name)}</strong>: ${esc(t("Exploration.AvoidRolled", { total: c.initiative }))}
      ${stat === "stealth" ? "" : `<br><em>${esc(t("Exploration.AvoidNotStealth"))}</em>`}</p>
      <table class="rf-ex-table">
        <thead><tr><th>${esc(t("Exploration.AvoidEnemy"))}</th><th>${esc(t("Exploration.AvoidDC"))}</th><th>${esc(t("Exploration.AvoidResult"))}</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p>${esc(condition ? t("Exploration.AvoidApplied", { condition: t(`Exploration.Condition.${condition}`) }) : t("Exploration.AvoidObserved"))}</p>`);
  }
  if (blocks.length) await chat(`<h3>${esc(activityName("avoid-notice"))}</h3>${blocks.join("")}<p class="rf-ex-note">${esc(t("Exploration.AvoidNote"))}</p>`, { gmOnly: true });
}

export async function applyAll(combat = game.combat) {
  await applyScout(combat, { quiet: true });
  await applyDefend(combat);
  if (combat?.started) await applyAvoidNotice(combat);
}

// ---- ganchos do combate (chamados do main.mjs) -------------------------------------------

/** Personagem entrou no combate: Efeito: Patrulhar antes da iniciativa. */
export async function onCombatantCreated(combatant) {
  if (!isPf2e() || !isActiveGM() || !getSetting("explorationAutoApply")) return;
  const actor = combatant.actor;
  if (actor?.alliance !== "party") return;
  if (!partyMembers().some(a => hasActivity(a, "scout"))) return;
  if (await addEffect(actor, SCOUT_EFFECT)) {
    await chat(`<p>${esc(t("Exploration.ChatScoutOne", { name: actor.name }))}</p>`);
  }
}

/** Rolou a iniciativa depois de o combate começar: resolve só esse personagem. */
export async function onInitiativeRolled(combatant, changes) {
  if (!isPf2e() || !isActiveGM() || !getSetting("explorationAutoApply")) return;
  if (!("initiative" in changes) || !Number.isFinite(changes.initiative)) return;
  const combat = combatant.parent;
  if (!combat?.started || !hasActivity(combatant.actor, "avoid-notice")) return;
  await applyAvoidNotice(combat, { only: combatant.id });
}

/** Começou o combate: escudos erguidos e quem evitou ser percebido. */
export async function onCombatStart(combat) {
  if (!isPf2e() || !game.user.isGM || !getSetting("explorationAutoApply")) return;
  await applyDefend(combat);
  await applyAvoidNotice(combat);
}
