'use strict';
/* Budget Hebdo — application de budget hebdomadaire (XPF)
   Données stockées localement (IndexedDB) + sauvegarde Google Drive. */

const APP_VERSION = '2.15.2';
const DRIVE_FOLDER = 'Budget Hebdo';
const DRIVE_DATA = 'budget-data.json';
// Moteur de lecture (Tesseract.js 5.1.1, licence Apache 2.0) hébergé avec l'app, dans le dossier tesseract/
const TESSERACT_URL = 'tesseract/tesseract.min.js';
const TESS_OPTS = { workerPath: 'tesseract/worker.min.js', corePath: 'tesseract', langPath: 'tesseract/lang' };

/* ---------- Outils dates (toujours en UTC pour éviter les décalages) ---------- */
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (s, n) => { const d = parseD(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const today = () => { const n = new Date(); return n.getFullYear() + '-' + pad(n.getMonth() + 1) + '-' + pad(n.getDate()); };
const mondayOf = s => { const d = parseD(s); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return ymd(d); };
const daysInMonth = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const addMonths = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return ymd(d).slice(0, 7); };
function isoWeek(s) {
  const d = parseD(s); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7 + 3);
  const y = d.getUTCFullYear(); const first = new Date(Date.UTC(y, 0, 4));
  first.setUTCDate(first.getUTCDate() - (first.getUTCDay() + 6) % 7 + 3);
  return { w: 1 + Math.round((d - first) / 6048e5), y };
}
const fdate = (s, o) => parseD(s).toLocaleDateString('fr-FR', Object.assign({ timeZone: 'UTC' }, o));
const fday = s => fdate(s, { weekday: 'long', day: 'numeric', month: 'long' });
const fshort = s => fdate(s, { day: 'numeric', month: 'short' });
const fmonth = ym => fdate(ym + '-01', { month: 'long', year: 'numeric' });

/* ---------- Outils divers ---------- */
const fmt = n => Math.round(n).toLocaleString('fr-FR').replace(/[  ]/g, ' ') + ' F';
const toInt = v => { const n = parseInt(String(v).replace(/[^\d-]/g, ''), 10); return isNaN(n) ? 0 : n; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = sel => document.querySelector(sel);
function toast(msg, ms = 2500) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), ms); }

/* ---------- Base de données (IndexedDB) ---------- */
const STORES = ['settings', 'incomeTypes', 'chargeTypes', 'categories', 'monthItems', 'expenses', 'photos'];
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('budget-hebdo', 1);
    r.onupgradeneeded = () => STORES.forEach(s => { if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'id' }); });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const tx = (store, mode, fn) => new Promise((res, rej) => {
  const t = db.transaction(store, mode); const st = t.objectStore(store); const out = fn(st);
  t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error);
});
const dbAll = s => new Promise((res, rej) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbGet = (s, id) => new Promise((res, rej) => { const r = db.transaction(s).objectStore(s).get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbPut = (s, o) => tx(s, 'readwrite', st => { st.put(o); });
const dbDel = (s, id) => tx(s, 'readwrite', st => { st.delete(id); });
const dbClear = s => tx(s, 'readwrite', st => { st.clear(); });

/* Données en mémoire (tout sauf les photos) */
const S = { settings: null, incomeTypes: [], chargeTypes: [], categories: [], monthItems: [], expenses: [] };
const LIST_STORES = ['incomeTypes', 'chargeTypes', 'categories', 'monthItems', 'expenses'];
function put(store, obj) { const arr = S[store]; const i = arr.findIndex(x => x.id === obj.id); if (i >= 0) arr[i] = obj; else arr.push(obj); dbPut(store, obj); invalidate(); }
function remove(store, id) { S[store] = S[store].filter(x => x.id !== id); dbDel(store, id); invalidate(); }
function saveSettings() { dbPut('settings', S.settings); invalidate(); }

function defaults() {
  const t = today();
  S.settings = { id: 'main', carryOver: true, startDate: mondayOf(t), clientId: '', lastBackup: null, months: {}, dataFileId: null, folderId: null };
  const inc = [
    { id: uid(), name: 'Salaire', variable: false, amount: 0, active: true, note: 'Reçu le 25 du mois précédent' },
    { id: uid(), name: 'Revenu complémentaire', variable: true, amount: 0, active: true, note: 'Reçu entre le 12 et le 17' }];
  const ch = ['Loyer', 'Électricité', 'Eau', 'Téléphone / Internet', 'Assurances', 'Crédit'].map(n => ({ id: uid(), name: n, amount: 0, active: true }));
  const cats = [
    ['Courses', '🛒', 'casino,carrefour,geant,géant,super u,leader price,champion,korail,johnston,ballande,marché,supermarche'],
    ['Carburant', '⛽', 'total,mobil,pacific energy,station,gazole,gasoil,essence,sp95,sans plomb,carburant'],
    ['Santé', '💊', 'pharmacie,médecin,docteur,laboratoire'],
    ['Maison', '🏠', 'bricolage,quincaillerie,mr bricolage,leroy'],
    ['Loisirs', '🎉', 'restaurant,snack,cinéma,bar'],
    ['Entretien', '🔧', 'garage,vidange,revision,révision,climatisation,clim'],
    ['Divers', '📦', '']].map(([name, icon, keywords]) => ({ id: uid(), name, icon, keywords, spread: name === 'Entretien' }));
  dbPut('settings', S.settings);
  inc.forEach(o => { S.incomeTypes.push(o); dbPut('incomeTypes', o); });
  ch.forEach(o => { S.chargeTypes.push(o); dbPut('chargeTypes', o); });
  cats.forEach(o => { S.categories.push(o); dbPut('categories', o); });
}

/* ---------- Calcul du budget ---------- */
let cache = { daily: new Map(), spentByDay: null };
function invalidate() { cache = { daily: new Map(), spentByDay: null }; if (typeof scheduleFileSync === 'function') scheduleFileSync(); if (typeof markDirty === 'function') markDirty(); }
/* ---------- Mois budgétaire ----------
   Avec un jour de début J (ex. 25), le mois budgétaire « novembre » va du 25 octobre au 24 novembre.
   J = 1 : mois civil classique. */
const cycleDay = () => Math.min(28, Math.max(1, +((S.settings && S.settings.cycleDay) || 1)));
/* Période générique commençant le jour p : clé « ym » = du p du mois précédent au p-1 du mois ym (p = 1 : mois civil) */
const pStart = (ym, p) => p === 1 ? ym + '-01' : addMonths(ym, -1) + '-' + pad(p);
const pEnd = (ym, p) => addDays(pStart(addMonths(ym, 1), p), -1);
const pLen = (ym, p) => Math.round((parseD(pEnd(ym, p)) - parseD(pStart(ym, p))) / 864e5) + 1;
const pOf = (s, p) => p === 1 ? s.slice(0, 7) : (parseD(s).getUTCDate() >= p ? addMonths(s.slice(0, 7), 1) : s.slice(0, 7));
const pIdx = (s, ym, p) => Math.round((parseD(s) - parseD(pStart(ym, p))) / 864e5);
const cycleStart = ym => pStart(ym, cycleDay());
const cycleEnd = ym => pEnd(ym, cycleDay());
const cycleLen = ym => pLen(ym, cycleDay());
const cycleOf = s => pOf(s, cycleDay());
const dayIdx = (s, ym) => pIdx(s, ym, cycleDay());
const inCycle = (s, ym) => !!s && s >= cycleStart(ym) && s <= cycleEnd(ym);
/* Chaque revenu a sa propre période (ex. salaire du 25 au 24, revenu complémentaire du 1er au 30/31) */
const isSliding = t => !!t && t.periodDay === 0; // période glissante : 1 mois à partir de la date de prise en compte
const incDay = t => isSliding(t) ? 1 : Math.min(28, Math.max(1, +((t && t.periodDay) || cycleDay())));
/* Même jour le mois suivant (31 jan → 28/29 fév) */
const addMonthDate = (s, n) => { const [y, m, d] = s.split('-').map(Number); const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate(); return ymd(new Date(Date.UTC(y, m - 1 + n, Math.min(d, last)))); };
const slideItems = t => S.monthItems.filter(i => i.kind === 'income' && i.typeId === t.id).sort((a, b) => a.date.localeCompare(b.date));
/* Fin de la période d'une saisie : 1 mois plus tard, ou la veille de la saisie suivante si elle arrive avant */
function slideEndOf(i) {
  const max = addDays(addMonthDate(i.date, 1), -1);
  const next = S.monthItems.filter(x => x.kind === 'income' && x.typeId === i.typeId && x.date > i.date).map(x => x.date).sort()[0];
  return next && addDays(next, -1) < max ? addDays(next, -1) : max;
}
const slideLenOf = i => Math.round((parseD(slideEndOf(i)) - parseD(i.date)) / 864e5) + 1;
const slideCovers = (t, s) => slideItems(t).some(i => s >= i.date && s <= slideEndOf(i));
/* Part d'un revenu à période glissante pour le jour s */
function slideOn(t, s) {
  let v = 0;
  if (!t.variable) ensureIncome(t, s.slice(0, 7));
  slideItems(t).forEach(i => {
    if (s < i.date || s > slideEndOf(i)) return;
    const ck = 's|' + i.id; let arr = cache.daily.get(ck);
    if (!arr) { arr = new Array(slideLenOf(i)).fill(0); spread(arr, i.amount, 0); cache.daily.set(ck, arr); }
    v += arr[Math.round((parseD(s) - parseD(i.date)) / 864e5)];
  });
  // jour non couvert par un montant saisi : estimation éventuelle (montant habituel réparti sur le mois civil)
  if (!v && t.active && t.estimate && t.amount > 0 && !slideCovers(t, s)) {
    const ym = s.slice(0, 7), ck = 'se|' + t.id + '|' + ym + '|' + t.amount; let arr = cache.daily.get(ck);
    if (!arr) { arr = new Array(pLen(ym, 1)).fill(0); spread(arr, t.amount, 0); cache.daily.set(ck, arr); }
    v = arr[parseD(s).getUTCDate() - 1];
  }
  return v;
}
const incTypeOf = id => S.incomeTypes.find(t => t.id === id) || { id, name: 'Revenu', variable: false, periodDay: cycleDay(), active: false };
const cycleLabel = ym => cycleDay() === 1 ? '' : `du ${fshort(cycleStart(ym))} au ${fshort(cycleEnd(ym))}`;
const curYm = () => cycleOf(today());
const startYm = () => cycleOf(S.settings.startDate);

/* ---------- Contrats annuels (assurances…) ----------
   t.contract = true, t.anniv = 'MM-JJ' (date anniversaire), t.rates = [{from: date du 1er prélèvement au tarif, amount}].
   Le montant d'un mois budgétaire = dernier tarif dont le 1er prélèvement tombe dans ce mois ou avant. */
const isContract = t => !!t && t.contract && !t.variable;
function amountFor(t, ym) {
  if (!isContract(t) || !(t.rates || []).length) return t.amount;
  const r = [...t.rates].sort((a, b) => a.from.localeCompare(b.from)).filter(x => cycleOf(x.from) <= ym).pop();
  return r ? r.amount : t.rates.slice().sort((a, b) => a.from.localeCompare(b.from))[0].amount;
}
/* Prochaine date anniversaire (encore « active » jusqu'à 30 jours après) */
function nextAnniv(t, ref) {
  if (!isContract(t) || !t.anniv) return null; ref = ref || today();
  const mm = t.anniv.slice(0, 2), dd = +t.anniv.slice(3);
  for (let y = +ref.slice(0, 4) - 1; y <= +ref.slice(0, 4) + 1; y++) { const d = y + '-' + mm + '-' + pad(Math.min(dd, daysInMonth(y + '-' + mm))); if (addDays(d, 30) >= ref) return d; }
  return null;
}
/* Rappel : de 30 jours avant à 30 jours après la date anniversaire, si aucun tarif n'a été saisi pour cette échéance */
function contractsDue() {
  const T = today();
  return S.chargeTypes.filter(t => t.active && isContract(t) && t.anniv).filter(t => {
    const N = nextAnniv(t, T); if (!N || T < addDays(N, -30)) return false;
    if ((t.annivAck || '') === N) return false;
    return !(t.rates || []).some(r => r.from >= addDays(N, -90) && r.set);
  });
}
/* Jour de prélèvement d'une charge fixe : la date de ce jour à l'intérieur du mois budgétaire ym (sinon le début du mois budgétaire) */
function dayInCycle(ym, d) { const p = cycleDay(), m = p === 1 || d < p ? ym : addMonths(ym, -1); return m + '-' + pad(Math.min(d, daysInMonth(m))); }
const chargeDate = (t, ym) => t && +t.day ? dayInCycle(ym, +t.day) : cycleStart(ym);
/* Crée les lignes du mois (revenus fixes + charges) à partir des types, une seule fois par mois */
function ensureMonth(ym) {
  if (ym < startYm()) return false;
  if (S.settings.months[ym]) return true;
  S.settings.months[ym] = true;
  S.chargeTypes.filter(t => t.active && !t.variable && amountFor(t, ym) > 0).forEach(t => put('monthItems', { id: uid(), month: ym, kind: 'charge', typeId: t.id, name: t.name, amount: amountFor(t, ym), date: chargeDate(t, ym), dday: !!+t.day, auto: true }));
  saveSettings();
  return true;
}
/* Revenu fixe : crée sa ligne pour sa période K, une seule fois */
function ensureIncome(t, K) {
  if (!t.active || t.variable || !(t.amount > 0)) return;
  const p = incDay(t); if (K < pOf(S.settings.startDate, p)) return;
  const flags = S.settings.incMonths = S.settings.incMonths || {}; const key = t.id + '|' + K;
  if (flags[key] === true || (flags[key] === undefined && p === cycleDay() && S.settings.months[K])) return; // déjà fait (y compris ancienne version)
  flags[key] = true;
  if (!S.monthItems.some(i => i.kind === 'income' && i.typeId === t.id && i.month === K)) put('monthItems', { id: uid(), month: K, kind: 'income', typeId: t.id, name: t.name, amount: t.amount, date: pStart(K, p), auto: true });
  saveSettings();
}
/* Quand on modifie un type, on répercute sur le mois en cours et les suivants (lignes automatiques seulement) */
function syncType(kind, t, deleted, fromYm) {
  if (kind === 'income') {
    const p = incDay(t), K0 = pOf(today(), p);
    S.monthItems.filter(i => i.kind === 'income' && i.typeId === t.id && i.month >= K0).forEach(i => {
      if (i.auto) remove('monthItems', i.id); else if (!deleted && i.name !== t.name) put('monthItems', { ...i, name: t.name });
    });
    const flags = S.settings.incMonths = S.settings.incMonths || {};
    for (let k = 0, K = K0; k < 36; k++, K = addMonths(K, 1)) flags[t.id + '|' + K] = false; // à recréer avec le nouveau montant
    saveSettings(); return;
  }
  const cur = fromYm && fromYm < curYm() ? fromYm : curYm();
  Object.keys(S.settings.months).filter(ym => ym >= cur).forEach(ym => {
    const items = S.monthItems.filter(i => i.month === ym && i.typeId === t.id);
    const autoIt = items.find(i => i.auto);
    const amt = amountFor(t, ym), wanted = !deleted && t.active && !t.variable && amt > 0;
    if (wanted) {
      if (autoIt) put('monthItems', { ...autoIt, amount: amt, name: t.name, date: chargeDate(t, ym), dday: !!+t.day });
      else if (!items.length) put('monthItems', { id: uid(), month: ym, kind, typeId: t.id, name: t.name, amount: amt, date: chargeDate(t, ym), dday: !!+t.day, auto: true });
    } else if (autoIt) remove('monthItems', autoIt.id);
    items.filter(i => !i.auto && !deleted).forEach(i => { if (i.name !== t.name) put('monthItems', { ...i, name: t.name }); });
  });
}
/* Répartit un montant entier sur des jours, sans perte d'arrondi */
function spread(arr, amount, from) {
  from = Math.max(0, Math.min(from, arr.length - 1));
  const n = arr.length - from; const base = Math.trunc(amount / n); let r = amount - base * n;
  for (let i = 0; i < n; i++) { let v = base; if (r > 0) { v++; r--; } else if (r < 0) { v--; r++; } arr[from + i] += v; }
}
/* Lignes de revenu d'un type pour sa période K (+ estimation si revenu variable pas encore saisi) */
function incomeEntries(t, K) {
  ensureIncome(t, K);
  const items = S.monthItems.filter(i => i.kind === 'income' && i.typeId === t.id && i.month === K);
  if (!items.length && t.active && t.variable && t.estimate && t.amount > 0 && K >= pOf(S.settings.startDate, incDay(t))) return [{ estimate: true, amount: t.amount, date: pStart(K, incDay(t)), auto: true }];
  return items;
}
const entryFrom = (i, K, p) => i.auto || (i.date === K + '-01' && !incTypeOf(i.typeId).variable) ? 0 : (i.date >= pStart(K, p) && i.date <= pEnd(K, p)) ? pIdx(i.date, K, p) : (i.date > pEnd(K, p) ? pLen(K, p) - 1 : 0);
/* Revenus par jour d'une période d'un type de revenu */
function incomeDaily(t, K) {
  const ck = 'i|' + t.id + '|' + K; if (cache.daily.has(ck)) return cache.daily.get(ck);
  const p = incDay(t), arr = new Array(pLen(K, p)).fill(0), byStart = {};
  incomeEntries(t, K).forEach(i => { const f = entryFrom(i, K, p); byStart[f] = (byStart[f] || 0) + i.amount; });
  Object.entries(byStart).forEach(([f, a]) => spread(arr, a, +f));
  cache.daily.set(ck, arr); return arr;
}
/* Charges variables (électricité, téléphone…) : la facture saisie est rattachée au mois budgétaire de son PRÉLÈVEMENT ;
   tant qu'elle n'est pas saisie, le montant habituel est compté (estimation). */
const hasBill = (t, ym) => S.monthItems.some(i => i.kind === 'charge' && i.typeId === t.id && i.month === ym);
function billsPending(ym) { if (ym < startYm()) return []; return S.chargeTypes.filter(t => t.active && t.variable && !hasBill(t, ym)); }
function chargeEntries(ym) {
  if (!ensureMonth(ym)) return [];
  const items = S.monthItems.filter(i => i.month === ym && i.kind === 'charge');
  billsPending(ym).filter(t => t.amount > 0).forEach(t => items.push({ estimate: true, typeId: t.id, name: t.name, amount: t.amount, month: ym }));
  return items;
}
/* Charges par jour d'un mois budgétaire */
function chargeDaily(ym) {
  const ck = 'c|' + ym; if (cache.daily.has(ck)) return cache.daily.get(ck);
  const arr = new Array(cycleLen(ym)).fill(0);
  const tot = chargeEntries(ym).reduce((s, i) => s + i.amount, 0); if (tot) spread(arr, -tot, 0);
  cache.daily.set(ck, arr); return arr;
}
/* ---------- Épargne ----------
   Lignes « saving » du mois budgétaire : sav = 'fixed' (virement programmé, réparti sur tout le mois comme une charge),
   'extra' (épargne exceptionnelle, retirée de sa date à la fin du mois budgétaire),
   'back' (retour d'épargne, ajouté de sa date à la fin du mois budgétaire, donc jusqu'au salaire suivant). */
/* Plusieurs virements mensuels nommés (Épargne, Investissement…) : settings.savLines = [{id, name, amount, day, active}].
   L'ancien réglage unique (settings.savings) devient la ligne 'main' ; ses lignes de mois sans sid lui appartiennent. */
function savLines() {
  if (!S.settings.savLines) { const o = S.settings.savings; S.settings.savLines = o && (o.amount > 0) ? [{ id: 'main', name: 'Épargne', amount: o.amount, day: o.day || 1, active: o.active !== false }] : []; }
  return S.settings.savLines;
}
const savLineOf = i => i.sid || 'main';
function savDate(ym, day) { const p = cycleDay(), d = Math.min(28, Math.max(1, +day || 1)); return p === 1 || d < p ? ym + '-' + pad(d) : addMonths(ym, -1) + '-' + pad(d); }
function ensureSaving(ym) {
  if (ym < startYm()) return;
  const flags = S.settings.savMonths = S.settings.savMonths || {}; let changed = false;
  savLines().forEach(l => {
    const key = l.id === 'main' ? ym : ym + '|' + l.id;
    if (flags[key] || !l.active || !(l.amount > 0)) return;
    flags[key] = true; changed = true;
    if (!S.monthItems.some(i => i.kind === 'saving' && i.sav === 'fixed' && i.month === ym && savLineOf(i) === l.id)) put('monthItems', { id: uid(), month: ym, kind: 'saving', sav: 'fixed', sid: l.id, name: l.name, amount: l.amount, date: savDate(ym, l.day), auto: true });
  });
  if (changed) saveSettings();
}
/* Une ligne modifiée ou supprimée : on répercute sur le mois en cours et les suivants (lignes automatiques seulement) */
function syncSavings(lineId, deleted) {
  const l = savLines().find(x => x.id === lineId), cur = curYm(), flags = S.settings.savMonths = S.settings.savMonths || {};
  S.monthItems.filter(i => i.kind === 'saving' && i.sav === 'fixed' && i.auto && i.month >= cur && savLineOf(i) === lineId).forEach(i => {
    if (!deleted && l && l.active && l.amount > 0) put('monthItems', { ...i, sid: lineId, name: l.name, amount: l.amount, date: savDate(i.month, l.day) }); else remove('monthItems', i.id);
  });
  Object.keys(flags).forEach(k => { const [ym, id] = k.split('|'); if ((id || 'main') === lineId && ym >= cur && !S.monthItems.some(i => i.kind === 'saving' && i.sav === 'fixed' && i.month === ym && savLineOf(i) === lineId)) delete flags[k]; });
  saveSettings();
}
const savItems = ym => { ensureSaving(ym); return S.monthItems.filter(i => i.kind === 'saving' && i.month === ym); };
const savSign = i => i.sav === 'back' ? 1 : -1;
function savingDaily(ym) {
  const ck = 'sv|' + ym; if (cache.daily.has(ck)) return cache.daily.get(ck);
  const arr = new Array(cycleLen(ym)).fill(0);
  savItems(ym).forEach(i => spread(arr, savSign(i) * i.amount, i.sav === 'fixed' ? 0 : (inCycle(i.date, ym) ? dayIdx(i.date, ym) : 0)));
  cache.daily.set(ck, arr); return arr;
}
function savTotals(ym) { const it = savItems(ym); const out = it.filter(i => i.sav !== 'back').reduce((s, i) => s + i.amount, 0), back = it.filter(i => i.sav === 'back').reduce((s, i) => s + i.amount, 0); return { out, back, net: out - back, items: it }; }
/* Tous les types de revenu, y compris ceux supprimés qui ont encore des lignes */
function incomeTypesAll() {
  const list = [...S.incomeTypes];
  S.monthItems.forEach(i => { if (i.kind === 'income' && !list.some(t => t.id === i.typeId)) list.push(incTypeOf(i.typeId)); });
  return list;
}
function incomeOn(s) { return incomeTypesAll().reduce((sum, t) => { if (isSliding(t)) return sum + slideOn(t, s); const p = incDay(t), K = pOf(s, p); return sum + incomeDaily(t, K)[pIdx(s, K, p)]; }, 0); }
const dayBudget = s => { if (s < S.settings.startDate) return 0; const ym = cycleOf(s); const k = dayIdx(s, ym); return incomeOn(s) + chargeDaily(ym)[k] + savingDaily(ym)[k] + spreadDaily(ym)[k]; };
function monthDaily(ym) { const a = []; for (let d = cycleStart(ym); d <= cycleEnd(ym); d = addDays(d, 1)) a.push(dayBudget(d)); return a; }
/* Dépenses « étalées » (entretien voiture, clim…) : retirées du budget de leur date jusqu'à la fin du mois budgétaire,
   comme une charge, au lieu de peser seulement sur la semaine où elles tombent. */
function spreadDaily(ym) {
  const ck = 'x|' + ym; if (cache.daily.has(ck)) return cache.daily.get(ck);
  const arr = new Array(cycleLen(ym)).fill(0);
  S.expenses.forEach(e => { if (e.spread && e.date >= S.settings.startDate && cycleOf(e.date) === ym) spread(arr, -e.amount, dayIdx(e.date, ym)); });
  cache.daily.set(ck, arr); return arr;
}
const spreadOn = s => s < S.settings.startDate ? 0 : -spreadDaily(cycleOf(s))[dayIdx(s, cycleOf(s))];
const allSpentOn = s => s < S.settings.startDate ? 0 : S.expenses.reduce((t, e) => t + (e.date === s ? e.amount : 0), 0);
function spentOn(s) {
  if (!cache.spentByDay) { cache.spentByDay = new Map(); S.expenses.forEach(e => { if (!e.spread) cache.spentByDay.set(e.date, (cache.spentByDay.get(e.date) || 0) + e.amount); }); }
  return s < S.settings.startDate ? 0 : (cache.spentByDay.get(s) || 0); // dépenses d'avant le début du suivi ignorées
}
function weekRaw(mon) {
  let budget = 0, spent = 0; const parts = {};
  for (let i = 0; i < 7; i++) { const d = addDays(mon, i); const b = dayBudget(d); budget += b; spent += spentOn(d); const ym = cycleOf(d); parts[ym] = (parts[ym] || 0) + b; }
  return { budget, spent, parts };
}
/* État d'une semaine avec report des semaines précédentes */
function weekState(mon) {
  const startMon = mondayOf(S.settings.startDate);
  let carry = 0;
  if (mon >= startMon) {
    for (let w = startMon; w < mon; w = addDays(w, 7)) { const r = weekRaw(w); carry = S.settings.carryOver ? carry + r.budget - r.spent : 0; }
  }
  const r = weekRaw(mon); const avail = r.budget + (S.settings.carryOver ? carry : 0);
  return { ...r, carry: S.settings.carryOver ? carry : 0, avail, remain: avail - r.spent };
}

/* ---------- Navigation & rendu ---------- */
const ui = { tab: 'week', week: mondayOf(today()), month: today().slice(0, 7) };
function go(tab, fromHistory) {
  if (!fromHistory) { if (tab !== 'week' && ui.tab === 'week') history.pushState({ tab }, ''); else if (tab !== 'week') history.replaceState({ tab }, ''); else if (ui.tab !== 'week' && history.state && history.state.tab) { ui.tab = 'week'; history.back(); return; } }
  ui.tab = tab; render(); window.scrollTo(0, 0);
}
let ignorePop = false;
window.addEventListener('popstate', () => {
  if (ignorePop) { ignorePop = false; return; }                                   // retour déclenché par la fermeture d'une fenêtre
  if (!$('#sheet').classList.contains('hidden')) { closeSheet(true); return; }  // bouton retour du téléphone : ferme la fenêtre
  if (ui.tab !== 'week') go('week', true); else { render(); window.scrollTo(0, 0); }
});
function render() {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === ui.tab));
  $('#fab').classList.toggle('hidden', ui.tab === 'settings');
  const v = $('#view');
  v.innerHTML = ui.tab === 'week' ? viewWeek() : ui.tab === 'month' ? viewMonth() : ui.tab === 'analysis' ? viewAnalysis() : viewSettings();
  loadThumbs(); prettySelects(v);
}
/* Listes déroulantes aux couleurs de l'app : la liste native du téléphone (grise) est remplacée
   par une liste intégrée. Le vrai <select> reste caché et reçoit la valeur choisie. */
function prettySelects(root) {
  root.querySelectorAll('select:not([data-pretty])').forEach(sel => {
    sel.dataset.pretty = '1'; sel.style.display = 'none';
    const box = document.createElement('div'); box.className = 'psel';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'psel-btn';
    const list = document.createElement('div'); list.className = 'psel-list hidden';
    const label = () => { btn.innerHTML = `<span>${esc(sel.selectedOptions[0] ? sel.selectedOptions[0].text : '')}</span><i>⌄</i>`; };
    [...sel.options].forEach(o => {
      const it = document.createElement('button'); it.type = 'button'; it.className = 'psel-item'; it.textContent = o.text; it.dataset.v = o.value;
      it.onclick = () => { sel.value = o.value; label(); list.classList.add('hidden'); box.classList.remove('open'); list.querySelectorAll('.psel-item').forEach(x => x.classList.toggle('on', x.dataset.v === sel.value)); sel.dispatchEvent(new Event('change', { bubbles: true })); };
      if (o.value === sel.value) it.classList.add('on');
      list.appendChild(it);
    });
    btn.onclick = () => { const open = list.classList.toggle('hidden') === false; box.classList.toggle('open', open); if (open) { const on = list.querySelector('.on'); if (on) list.scrollTop = on.offsetTop - list.clientHeight / 2; } };
    label(); box.append(btn, list); sel.after(box);
  });
}
function status(remain, avail) { if (remain < 0) return 'bad'; if (avail === 0 && remain === 0) return 'ok'; if (avail <= 0) return remain > 0 ? 'ok' : 'bad'; return remain / avail < 0.25 ? 'warn' : 'ok'; }
const catOf = id => S.categories.find(c => c.id === id) || { name: 'Sans catégorie', icon: '❔' };
const HUES = [145, 200, 30, 280, 340, 50, 175, 230];
const catHue = id => HUES[Math.max(0, S.categories.findIndex(c => c.id === id)) % HUES.length];

/* ---------- Solde du compte bancaire ----------
   Solde saisi à une date + revenus reçus depuis − charges fixes des mois budgétaires commencés depuis − dépenses saisies depuis. */
function accountState() {
  const a = S.settings.account; if (!a || !a.date) return null;
  const D = a.date, T = today(); if (T < D) return { ...a, incomes: [], charges: [], savings: [], spent: 0, balance: a.amount };
  for (let d = D; d <= T; d = addDays(d, 1)) incomeOn(d); // crée les lignes de revenus fixes des périodes concernées
  const incomes = S.monthItems.filter(i => i.kind === 'income' && i.date > D && i.date <= T).sort((x, y) => x.date.localeCompare(y.date));
  const charges = [];
  for (let ym = cycleOf(D); cycleStart(ym) <= T; ym = addMonths(ym, 1)) {
    const cs = cycleStart(ym); if (!(cs > D || (a.pendingCharges && ym === cycleOf(D)))) continue;
    ensureMonth(ym); const tot = S.monthItems.filter(i => i.month === ym && i.kind === 'charge' && !i.bill && !i.dday).reduce((s, i) => s + i.amount, 0);
    if (tot) charges.push({ ym, amount: tot });
  }
  // factures, échéances et charges avec un jour de prélèvement : déduites à leur date
  for (let ym = cycleOf(D); cycleStart(ym) <= T; ym = addMonths(ym, 1)) ensureMonth(ym);
  const bills = S.monthItems.filter(i => i.kind === 'charge' && (i.bill || i.dday) && i.date > D && i.date <= T).sort((x, y) => x.date.localeCompare(y.date));
  bills.forEach(i => charges.push({ bill: true, plan: i.plan, name: i.name, date: i.date, amount: i.amount }));
  for (let ym = cycleOf(D); cycleStart(ym) <= T; ym = addMonths(ym, 1)) ensureSaving(ym);
  const savings = S.monthItems.filter(i => i.kind === 'saving' && i.date > D && i.date <= T).sort((x, y) => x.date.localeCompare(y.date));
  const tS = savings.reduce((s, i) => s + savSign(i) * i.amount, 0);
  const spent = S.expenses.filter(e => e.date >= D && e.date <= T).reduce((s, e) => s + e.amount, 0);
  const tI = incomes.reduce((s, i) => s + i.amount, 0), tC = charges.reduce((s, c) => s + c.amount, 0);
  return { ...a, incomes, charges, savings, spent, tI, tC, tS, balance: a.amount + tI - tC + tS - spent };
}
function accountCard() {
  const st = accountState();
  if (!st) return `<div class="acct" onclick="A.accountSet()"><span class="ico">🏦</span><div class="mid"><div>Solde du compte bancaire</div><small>Touche pour saisir ton solde de départ</small></div><div class="amt">›</div></div>`;
  return `<div class="acct" onclick="A.accountDetail()"><span class="ico">🏦</span><div class="mid"><div>Compte bancaire (estimé)</div><small>d’après ton solde du ${fshort(st.date)}</small></div><div class="amt ${st.balance < 0 ? 'neg' : ''}">${fmt(st.balance)}</div></div>`;
}
function banners() {
  let h = '';
  const noIncome = !S.monthItems.some(i => i.kind === 'income') && !S.incomeTypes.some(t => t.amount > 0);
  if (noIncome) h += `<div class="banner">👋 Bienvenue ! Commence par saisir ton salaire et tes charges fixes dans <b>Réglages</b>.<br><button class="btn" onclick="go('settings')">Ouvrir les réglages</button></div>`;
  const lb = S.settings.lastBackup;
  h += syncBanner();
  if (!S.settings.driveAuto && !noIncome && S.expenses.length && (!lb || Date.now() - lb > 7 * 864e5)) h += `<div class="banner">☁️ ${lb ? 'Dernière sauvegarde il y a plus de 7 jours.' : 'Aucune sauvegarde pour l’instant.'} <br><button class="btn" onclick="A.backup()">Sauvegarder sur Google Drive</button></div>`;
  if (dirHandle && fileState === 'locked') h += `<div class="banner">🔒 L’enregistrement dans le dossier « ${esc(dirHandle.name)} » attend ton autorisation.<br><button class="btn" onclick="A.fileUnlock()">Réactiver</button></div>`;
  contractsDue().forEach(t => { const N = nextAnniv(t); h += `<div class="banner">📑 <b>${esc(t.name)}</b> : échéance annuelle le ${fshort(N)}. Le tarif change-t-il (bonus, malus, révision) ?<div class="btns"><button class="btn" onclick="A.contractRate('${t.id}')">Nouveau tarif</button><button class="btn ghost" onclick="A.contractSame('${t.id}')">Montant inchangé</button></div></div>`; });
  const bp = billsPending(curYm());
  if (bp.length) h += `<div class="banner">🧾 Facture${bp.length > 1 ? 's' : ''} attendue${bp.length > 1 ? 's' : ''} pour ce mois : <b>${bp.map(t => esc(t.name)).join(', ')}</b>${bp.some(t => t.amount > 0) ? ' (montant habituel compté en attendant)' : ''}.<br><button class="btn" onclick="A.addBill('${curYm()}','${bp[0].id}')">Saisir la facture</button></div>`;
  const pend = pendingVariable(curYm());
  if (pend.length) h += `<div class="banner">⏳ En attente ce mois-ci : <b>${pend.map(t => esc(t.name)).join(', ')}</b>${estimatesFor(curYm()).length ? ' (estimation déjà comptée)' : ''}. Dès réception, saisis le montant réel pour mettre à jour tes semaines.<br><button class="btn" onclick="A.addIncome('${curYm()}','${pend[0].id}')">Saisir le montant reçu</button></div>`;
  return h;
}
/* Revenus variables pas encore saisis ce mois-ci, mais dont l'estimation doit être comptée */
const incKeyFor = (t, ym) => pOf(ym === curYm() ? today() : cycleEnd(ym), incDay(t)); // période du revenu à saisir pour ce mois budgétaire
const incRef = ym => ym === curYm() ? today() : cycleEnd(ym);
/* Un revenu variable est « saisi » pour ce mois si : sa période en cours a une saisie, ou une saisie arrive plus tard dans ce mois budgétaire,
   ou (période fixe) sa période en cours a commencé avant le début du suivi (rien à saisir pour elle). */
const laterEntry = (t, ym) => S.monthItems.some(i => i.kind === 'income' && i.typeId === t.id && i.date > incRef(ym) && i.date <= cycleEnd(ym));
const hasEntry = (t, ym) => isSliding(t) ? (slideCovers(t, incRef(ym)) || laterEntry(t, ym))
  : (S.monthItems.some(i => i.kind === 'income' && i.month === incKeyFor(t, ym) && i.typeId === t.id) || laterEntry(t, ym) || pStart(incKeyFor(t, ym), incDay(t)) < S.settings.startDate);
function estimatesFor(ym) {
  if (ym < startYm()) return [];
  return S.incomeTypes.filter(t => t.active && t.variable && t.estimate && t.amount > 0 && !hasEntry(t, ym));
}
function pendingVariable(ym) {
  if (ym < startYm()) return [];
  return S.incomeTypes.filter(t => t.active && t.variable && !hasEntry(t, ym));
}

function viewWeek() {
  const mon = ui.week, sun = addDays(mon, 6), st = weekState(mon), { w } = isoWeek(mon);
  const cls = status(st.remain, st.avail);
  const pct = st.avail > 0 ? Math.min(100, Math.max(0, st.spent / st.avail * 100)) : 100;
  const t = today(), isCur = t >= mon && t <= sun;
  let perday = '';
  if (isCur) { const left = Math.round((parseD(sun) - parseD(t)) / 864e5) + 1; perday = st.avail === 0 && st.spent === 0 ? '' : st.remain > 0 ? `≈ ${fmt(st.remain / left)} par jour pendant ${left} jour${left > 1 ? 's' : ''}` : 'Budget de la semaine épuisé'; }
  const partsTxt = Object.keys(st.parts).length > 1 ? Object.entries(st.parts).map(([ym, v]) => `${fmt(v)} de budget de ${fdate(ym + '-01', { month: 'long' })}`).join(' + ') : '';
  const leftRatio = st.avail > 0 ? Math.min(1, Math.max(0, st.remain / st.avail)) : 0;
  const C = 2 * Math.PI * 52;
  let mood;
  if (st.avail === 0 && st.spent === 0) mood = 'Prêt à démarrer 🚀';
  else if (t > sun) mood = st.remain >= 0 ? `Semaine réussie ! ${S.settings.carryOver ? fmt(st.remain) + ' reportés 🎉' : '🎉'}` : 'Semaine dépassée, on se rattrape 💪';
  else if (t < mon) mood = 'Semaine à venir 🔮';
  else if (cls === 'bad') mood = 'Oups, budget dépassé 😬 On ralentit un peu.';
  else if (cls === 'warn') mood = 'Attention, on lève le pied 🐢';
  else mood = leftRatio > 0.6 ? 'Tout roule, continue comme ça 👌' : 'Sur la bonne voie 🙂';
  // Barres « onde » : dépenses de chaque jour de la semaine
  const days = [...Array(7)].map((_, i) => { const d = addDays(mon, i); return { d, v: spentOn(d), b: dayBudget(d) }; });
  const ref = Math.max(1, ...days.map(x => x.v), ...days.map(x => x.b));
  const wave = days.map((x, i) => `<div class="wv ${x.d === t ? 'today' : ''} ${x.v > x.b && x.b >= 0 && x.v > 0 ? 'over' : ''}" title="${fmt(x.v)}"><i style="height:${Math.max(6, Math.round(x.v / ref * 100))}%"></i><span>${'LMMJVSD'[i]}</span></div>`).join('');
  // Catégories de la semaine (cercles)
  const wk = S.expenses.filter(e => e.date >= mon && e.date <= sun);
  const catTot = S.categories.map(c => ({ c, v: wk.filter(e => e.categoryId === c.id).reduce((s, e) => s + e.amount, 0) }));
  const circles = catTot.map(({ c, v }) => `<button class="cat-circle ${v ? 'has' : ''}" onclick="A.expense(null,'${c.id}')"><span class="cc-ico">${c.icon || '•'}</span><b>${esc(c.name)}</b><small>${v ? fmt(v) : '—'}</small></button>`).join('');
  let h = `<header class="topbar">
    <button class="nav-btn" onclick="A.week(-1)" aria-label="Semaine précédente">‹</button>
    <div class="tb-mid"><div class="wk-title">Semaine ${w}</div><div class="wk-sub">du ${fshort(mon)} au ${fshort(sun)}</div></div>
    <button class="nav-btn" onclick="A.week(1)" aria-label="Semaine suivante">›</button>
  </header>
  <section class="hero ${cls}">
    <div class="hero-row"><span class="hero-label">Reste à dépenser</span>${!isCur ? `<button class="today-btn" onclick="A.thisWeek()">↩ Cette semaine</button>` : ''}</div>
    <div class="remain">${fmt(st.remain)}</div>
    <div class="hero-sub">sur ${fmt(st.avail)} disponibles</div>
    <div class="mood">${mood}</div>
    <div class="wave">${wave}</div>
    ${perday ? `<div class="perday">${perday}</div>` : ''}
  </section>
  ${isCur ? banners() : ''}
  <div class="stats">
    <div class="stat"><small>Budget</small><b>${fmt(st.budget)}</b></div>
    <div class="stat"><small>Report</small><b class="${st.carry < 0 ? 'neg' : st.carry > 0 ? 'pos' : ''}">${st.carry > 0 ? '+' : ''}${fmt(st.carry)}</b></div>
    <div class="stat"><small>Dépensé</small><b>${fmt(st.spent)}</b></div>
  </div>
  ${partsTxt ? `<p class="help" style="padding:0 22px">Semaine à cheval sur deux mois : ${partsTxt}</p>` : ''}
  ${accountCard()}
  <div class="section"><h2>Par catégorie</h2></div>
  <div class="circles">${circles}</div>
  <div class="section"><h2>Mes dépenses</h2>`;
  const exps = S.expenses.filter(e => e.date >= mon && e.date <= sun).sort((a, b) => b.date.localeCompare(a.date) || (b.created || 0) - (a.created || 0));
  if (!exps.length) h += `<div class="list"><div class="empty"><div class="empty-ico">🌱</div>Aucune dépense cette semaine.<br>Touche le bouton <b>+</b> pour en ajouter une.</div></div>`;
  let day = null;
  exps.forEach(e => {
    if (e.date !== day) {
      if (day) h += '</div>';
      day = e.date; const tot = exps.filter(x => x.date === day).reduce((s, x) => s + x.amount, 0);
      h += `<div class="day-title"><span style="text-transform:capitalize">${fday(day)}</span><span>${fmt(tot)}</span></div><div class="list">`;
    }
    h += expRow(e);
  });
  if (day) h += '</div>';
  return h + '</div>';
}
function expRow(e) {
  const c = catOf(e.categoryId);
  return `<div class="row" onclick="A.expense('${e.id}')">
    ${e.photoId ? `<img class="thumb" data-photo="${e.photoId}" alt="">` : `<span class="bubble" style="--h:${catHue(e.categoryId)}">${c.icon || '•'}</span>`}
    <div class="mid"><div>${esc(e.note || c.name)}</div><small>${esc(c.name)}${e.spread ? ' · 📆 étalée sur le mois' : ''}${e.photoId ? ' · 📷' : ''}</small></div>
    <div class="amt">${fmt(e.amount)}</div></div>`;
}

function viewMonth() {
  const ym = ui.month; ensureMonth(ym);
  const ch = ym < startYm() ? [] : chargeEntries(ym);
  // Revenus : chaque ligne avec la part qui tombe dans ce mois budgétaire
  const c0 = cycleStart(ym), c1 = cycleEnd(ym), inc = [];
  let tInc = 0;
  for (let d = c0; d <= c1; d = addDays(d, 1)) tInc += incomeOn(d); // vue complète du mois, même avant le début du suivi
  incomeTypesAll().forEach(t => {
    if (isSliding(t)) {
      slideItems(t).forEach(i => {
        const end = slideEndOf(i), arr = new Array(slideLenOf(i)).fill(0); spread(arr, i.amount, 0);
        let part = 0; for (let d = c0; d <= c1; d = addDays(d, 1)) if (d >= i.date && d <= end) part += arr[Math.round((parseD(d) - parseD(i.date)) / 864e5)];
        if (part) inc.push({ ...i, part, from: i.date, to: end });
      });
      if (t.estimate && t.amount > 0) { let part = 0; for (let d = c0; d <= c1; d = addDays(d, 1)) if (!slideCovers(t, d)) part += slideOn(t, d); if (part) inc.push({ estimate: true, typeId: t.id, name: t.name, amount: t.amount, part, from: c0, to: c1 }); }
      return;
    }
    const p = incDay(t), keys = [...new Set([pOf(c0, p), pOf(c1, p)])];
    keys.forEach(K => incomeEntries(t, K).forEach(e => {
      const arr = new Array(pLen(K, p)).fill(0); spread(arr, e.amount, entryFrom(e, K, p));
      let part = 0; for (let d = pStart(K, p), j = 0; d <= pEnd(K, p); d = addDays(d, 1), j++) if (d >= c0 && d <= c1) part += arr[j];
      if (part) inc.push({ ...e, typeId: t.id, name: e.name || t.name, K, p, part, from: addDays(pStart(K, p), entryFrom(e, K, p)), to: pEnd(K, p) });
    }));
  });
  const est = estimatesFor(ym), tCh = ch.reduce((s, i) => s + i.amount, 0);
  const pend = pendingVariable(ym);
  const before = ym < startYm();
  const sv = before ? { out: 0, back: 0, net: 0, items: [] } : savTotals(ym);
  const spr = before ? [] : S.expenses.filter(e => e.spread && e.date >= S.settings.startDate && cycleOf(e.date) === ym).sort((a, b) => a.date.localeCompare(b.date));
  const tSp = spr.reduce((s, e) => s + e.amount, 0);
  let h = `<header class="topbar"><button class="nav-btn" onclick="A.month(-1)">‹</button><div class="tb-mid"><div class="wk-title cap">${fmonth(ym)}</div><div class="wk-sub">${cycleDay() === 1 ? 'Vue du mois' : 'Mois budgétaire ' + cycleLabel(ym)}</div></div><button class="nav-btn" onclick="A.month(1)">›</button></header>
    <section class="hero ${tInc - tCh - sv.net - tSp < 0 ? 'bad' : 'ok'}"><div class="hero-row"><span class="hero-label">Solde du mois</span></div>
    <div class="remain">${fmt(tInc - tCh - sv.net - tSp)}</div><div class="hero-sub">${fmt(tInc)} de revenus sur la période − ${fmt(tCh)} de charges${sv.net ? ` − ${fmt(sv.net)} d’épargne` : ''}${tSp ? ` − ${fmt(tSp)} d’entretien` : ''}</div></section>`;
  if (before) return h + `<div class="empty">Ce mois est avant la date de début de suivi (${fshort(S.settings.startDate)}).<br>Tu peux la modifier dans Réglages.</div>`;
  h += `<div class="section"><h2>Revenus <button onclick="A.addIncome('${ym}')">+ Ajouter</button></h2><div class="list">`;
  inc.sort((a, b) => a.from.localeCompare(b.from)).forEach(i => h += `<div class="row" ${i.id ? `onclick="A.editItem('${i.id}')"` : `onclick="A.addIncome('${ym}','${i.typeId}')"`}><span class="ico">${i.estimate ? '⏳' : '💶'}</span><div class="mid"><div>${esc(i.name)}${i.estimate ? ' (estimation)' : ''}</div><small>du ${fshort(i.from)} au ${fshort(i.to)}${i.estimate ? ` · ≈ ${fmt(i.part)} sur ce mois` : i.part !== i.amount ? ` · ${fmt(i.part)} sur ce mois` : ''}</small></div><div class="amt pos">+${fmt(i.amount)}</div></div>`);
  pend.filter(t => !est.includes(t)).forEach(t => { h += `<div class="row" onclick="A.addIncome('${ym}','${t.id}')"><span class="ico">⏳</span><div class="mid"><div>${esc(t.name)}</div><small class="pending">En attente — touche pour saisir le montant</small></div><div class="amt">—</div></div>`; });
  if (!inc.length && !pend.length) h += `<div class="empty">Aucun revenu. Ajoute tes types de revenus dans Réglages.</div>`;
  h += `</div></div><div class="section"><h2>Charges <button onclick="A.chargeMenu('${ym}')">+ Ajouter</button></h2><div class="list">`;
  ch.sort((a, b) => b.amount - a.amount).forEach(i => h += i.estimate
    ? `<div class="row" onclick="A.addBill('${ym}','${i.typeId}')"><span class="ico" style="--h:20">⏳</span><div class="mid"><div>${esc(i.name)} (estimation)</div><small class="pending">Facture pas encore saisie — touche pour la saisir</small></div><div class="amt neg">≈ −${fmt(i.amount)}</div></div>`
    : `<div class="row" onclick="A.editItem('${i.id}')"><span class="ico" style="--h:20">${i.plan ? '📆' : i.bill ? '🧾' : '📄'}</span><div class="mid"><div>${esc(i.name)}</div>${i.bill ? `<small>${i.plan ? 'échéance' : 'facture'} prélevée le ${fshort(i.date)}</small>` : i.dday ? `<small>prélevée le ${fshort(i.date)}</small>` : ''}</div><div class="amt neg">−${fmt(i.amount)}</div></div>`);
  billsPending(ym).filter(t => !(t.amount > 0)).forEach(t => h += `<div class="row" onclick="A.addBill('${ym}','${t.id}')"><span class="ico" style="--h:20">⏳</span><div class="mid"><div>${esc(t.name)}</div><small class="pending">En attente — touche pour saisir la facture</small></div><div class="amt">—</div></div>`);
  if (!ch.length) h += `<div class="empty">Aucune charge fixe ce mois-ci.</div>`;
  h += `</div></div>`;
  // Dépenses étalées (entretien)
  if (spr.length) {
    h += `<div class="section"><h2>Dépenses étalées</h2><div class="list">`;
    spr.forEach(e => { const c = catOf(e.categoryId); h += `<div class="row" onclick="A.expense('${e.id}')"><span class="ico" style="--h:${catHue(c.id)}">${c.icon || '🔧'}</span><div class="mid"><div>${esc(e.note || c.name)}</div><small>le ${fshort(e.date)} · réparti du ${fshort(e.date)} au ${fshort(cycleEnd(ym))}</small></div><div class="amt neg">−${fmt(e.amount)}</div></div>`; });
    h += `</div></div>`;
  }
  // Épargne : virements vers l'épargne et retours
  h += `<div class="section"><h2>Épargne <button onclick="A.savingMenu('${ym}')">+ Ajouter</button></h2><div class="list">`;
  sv.items.sort((a, b) => a.date.localeCompare(b.date)).forEach(i => { const k = SAV[i.sav]; h += `<div class="row" onclick="A.editItem('${i.id}')"><span class="ico" style="--h:${k.hue}">${i.sav === 'fixed' && /invest/i.test(i.name) ? '📈' : k.ico}</span><div class="mid"><div>${esc(i.name)}</div><small>le ${fshort(i.date)} · ${k.sub(i)}</small></div><div class="amt ${i.sav === 'back' ? 'pos' : 'neg'}">${i.sav === 'back' ? '+' : '−'}${fmt(i.amount)}</div></div>`; });
  if (!sv.items.length) h += `<div class="empty">Aucun mouvement d’épargne ce mois-ci.${savLines().some(l => l.active) ? '' : '<br>Règle tes virements mensuels dans Réglages › Épargne et investissement.'}</div>`;
  else h += `<div class="row total-row"><span class="ico">🐷</span><div class="mid"><div>Épargne réelle du mois</div><small>${fmt(sv.out)} mis de côté − ${fmt(sv.back)} repris</small></div><div class="amt ${sv.net < 0 ? 'neg' : 'pos'}">${fmt(sv.net)}</div></div>`;
  h += `</div></div>`;
  // Répartition par semaine
  const first = cycleStart(ym), last = cycleEnd(ym);
  const arr = monthDaily(ym); const curMon = mondayOf(today());
  h += `<div class="section"><h2>Répartition par semaine</h2><table class="weeks"><tr><th>Semaine</th><th>Dates</th><th>Jours</th><th>Part du mois</th></tr>`;
  for (let m = mondayOf(first); m <= last; m = addDays(m, 7)) {
    let days = 0, part = 0;
    for (let i = 0; i < 7; i++) { const d = addDays(m, i); if (d >= first && d <= last && d >= S.settings.startDate) { days++; part += arr[dayIdx(d, ym)]; } }
    h += `<tr class="${m === curMon ? 'cur' : ''}" onclick="A.openWeek('${m}')"><td><b>S${isoWeek(m).w}</b></td><td>${fshort(m)} → ${fshort(addDays(m, 6))}</td><td>${days}</td><td><b>${fmt(part)}</b></td></tr>`;
  }
  h += `</table><p class="help">Les charges et l’épargne programmée sont réparties sur tous les jours du mois ; chaque revenu, dépense étalée, épargne exceptionnelle ou retour d’épargne à partir de sa date. Une semaine à cheval prend une part de chaque mois.</p></div>`;
  // Dépenses du mois par catégorie
  const exps = S.expenses.filter(e => e.date >= first && e.date <= last); const tExp = exps.reduce((s, e) => s + e.amount, 0);
  const byCat = {}; exps.forEach(e => byCat[e.categoryId] = (byCat[e.categoryId] || 0) + e.amount);
  h += `<div class="section"><h2>Dépenses du mois</h2><div class="list">`;
  Object.entries(byCat).sort((a, b) => b[1] - a[1]).forEach(([id, v]) => { const c = catOf(id); h += `<div class="row"><span class="ico" style="--h:${catHue(c.id)}">${c.icon}</span><div class="mid"><div>${esc(c.name)}</div><small>${Math.round(v / tExp * 100)} %</small></div><div class="amt">${fmt(v)}</div></div>`; });
  h += `<div class="row total-row"><span class="ico">Σ</span><div class="mid"><div>Total dépensé</div></div><div class="amt">${fmt(tExp)}</div></div>
    <div class="row total-row"><span class="ico">=</span><div class="mid"><div>Reste sur le mois</div></div><div class="amt ${tInc - tCh - sv.net - tExp < 0 ? 'neg' : 'pos'}">${fmt(tInc - tCh - sv.net - tExp)}</div></div></div></div>`;
  return h;
}

function viewSettings() {
  const st = S.settings;
  let h = `<header class="topbar"><button class="nav-btn" onclick="go('week')" aria-label="Retour à l’accueil">‹</button><div class="tb-mid"><div class="wk-title">Réglages</div><div class="wk-sub">Revenus, charges, catégories et sauvegarde</div></div><span class="nav-spacer"></span></header>`;
  h += `<div class="section"><h2>Types de revenus <button onclick="A.incomeType()">+ Ajouter</button></h2><div class="list">`;
  S.incomeTypes.forEach(t => h += `<div class="row" onclick="A.incomeType('${t.id}')"><span class="ico">💶</span><div class="mid"><div>${esc(t.name)}${t.active ? '' : ' (inactif)'}</div><small>${t.variable ? (t.estimate ? 'Variable · estimation comptée' : 'Variable · compté à réception') : 'Fixe'} · ${isSliding(t) ? '1 mois à partir de la date de prise en compte' : incDay(t) === 1 ? 'du 1er à la fin du mois' : 'du ' + incDay(t) + ' au ' + (incDay(t) - 1)}</small></div><div class="amt">${t.variable ? (t.amount ? '≈ ' + fmt(t.amount) : '—') : fmt(t.amount)}</div></div>`);
  h += `</div></div><div class="section"><h2>Charges <button onclick="A.chargeType()">+ Ajouter</button></h2><div class="list">`;
  S.chargeTypes.forEach(t => h += `<div class="row" onclick="A.chargeType('${t.id}')"><span class="ico" style="--h:20">${t.variable ? '🧾' : '📄'}</span><div class="mid"><div>${esc(t.name)}${t.active ? '' : ' (inactif)'}</div><small>${t.variable ? 'Variable · facture saisie au prélèvement' : (isContract(t) && t.anniv ? 'Contrat annuel · échéance le ' + fshort(nextAnniv(t)) : 'Fixe') + (+t.day ? ' · prélevé le ' + t.day : '')}</small></div><div class="amt">${t.variable ? (t.amount ? '≈ ' + fmt(t.amount) : '—') : fmt(amountFor(t, curYm()))}</div></div>`);
  const tI = S.incomeTypes.filter(t => t.active && !t.variable).reduce((s, t) => s + t.amount, 0), tC = S.chargeTypes.filter(t => t.active).reduce((s, t) => s + amountFor(t, curYm()), 0);
  const tV = S.incomeTypes.filter(t => t.active && t.variable).reduce((s, t) => s + (t.amount || 0), 0);
  h += `<div class="row total-row"><span class="ico">=</span><div class="mid"><div>Solde mensuel de base</div><small>revenus fixes − charges</small></div><div class="amt ${tI - tC < 0 ? 'neg' : 'pos'}">${fmt(tI - tC)}</div></div>`;
  if (tV) h += `<div class="row total-row"><span class="ico">≈</span><div class="mid"><div>Avec les revenus variables</div><small>en comptant leurs montants habituels</small></div><div class="amt ${tI + tV - tC < 0 ? 'neg' : 'pos'}">${fmt(tI + tV - tC)}</div></div>`;
  const tS = savLines().filter(l => l.active).reduce((s, l) => s + (l.amount || 0), 0);
  if (tS) h += `<div class="row total-row"><span class="ico">🐷</span><div class="mid"><div>Après épargne</div><small>revenus fixes − charges − épargne</small></div><div class="amt ${tI - tC - tS < 0 ? 'neg' : 'pos'}">${fmt(tI - tC - tS)}</div></div>`;
  h += `</div><p class="help">Une modification s’applique au mois en cours et aux suivants. Pour un changement ponctuel, modifie la ligne dans l’onglet Mois.</p></div>`;
  h += `<div class="section"><h2>Épargne et investissement <button onclick="A.savLine()">+ Ajouter</button></h2><div class="list">`;
  savLines().forEach(l => h += `<div class="row" onclick="A.savLine('${l.id}')"><span class="ico" style="--h:150">${/invest/i.test(l.name) ? '📈' : '🐷'}</span><div class="mid"><div>${esc(l.name)}${l.active ? '' : ' (inactif)'}</div><small>virement mensuel</small></div><div class="amt">${fmt(l.amount || 0)}</div></div>`);
  if (!savLines().length) h += `<div class="empty">Aucun virement mensuel. Touche + Ajouter (ex. Épargne, Investissement).</div>`;
  h += `</div><p class="help">Chaque virement mensuel est retiré de ton budget comme une charge, mais compté dans ton épargne et affiché à part dans l’onglet Analyse. Une épargne exceptionnelle (prime…) ou un retour d’épargne se saisit avec le bouton <b>+</b>.</p></div>`;
  h += `<div class="section"><h2>Catégories de dépenses <button onclick="A.category()">+ Ajouter</button></h2><div class="list">`;
  S.categories.forEach(c => h += `<div class="row" onclick="A.category('${c.id}')"><span class="ico" style="--h:${catHue(c.id)}">${c.icon}</span><div class="mid"><div>${esc(c.name)}</div><small>${esc((c.keywords || '').split(',').map(k => k.trim()).filter(Boolean).join(', ') || 'aucun mot-clé')}</small></div></div>`);
  h += `</div></div>`;
  h += `<div class="section"><h2>Options</h2><div class="list" style="padding:4px 14px">
    <label class="chk"><input type="checkbox" ${st.carryOver ? 'checked' : ''} onchange="A.setCarry(this.checked)"> Reporter le reste (ou le dépassement) sur la semaine suivante</label>
    <label class="f"><span>Thème de l’affichage</span><select onchange="A.setTheme(this.value)">${[['slate','🌊 Ardoise (gris et bleu)'],['dark','🌙 Nuit violette'],['light','☀️ Clair'],['auto','Automatique (comme le téléphone)']].map(([v,l])=>`<option value="${v}" ${(st.theme||'slate')===v?'selected':''}>${l}</option>`).join('')}</select></label>
    <label class="f"><span>Début du mois budgétaire</span><select onchange="A.setCycle(this.value)">${[1, ...Array.from({ length: 27 }, (_, i) => i + 2)].map(d => `<option value="${d}" ${cycleDay() === d ? 'selected' : ''}>${d === 1 ? 'Le 1er (mois civil)' : 'Le ' + d + ' du mois précédent'}</option>`).join('')}</select></label>
    <p class="help">Choisis le jour où arrive ton salaire : avec « le 25 », le budget de novembre va du 25 octobre au 24 novembre.</p>
    <label class="f"><span>Début du suivi (le budget est calculé à partir de cette date)</span><input type="date" value="${st.startDate}" onchange="A.setStart(this.value)"></label></div></div>`;
  h += `<div class="section"><h2>Sauvegarde Google Drive</h2><div class="list" style="padding:4px 14px 14px">
    <label class="f"><span>Identifiant client Google (voir le guide d’installation)</span><input id="cid" value="${esc(clientId())}" placeholder="xxxxxxxx.apps.googleusercontent.com"></label><button class="btn ghost block" onclick="A.setClientId($('#cid').value)">Enregistrer l’identifiant</button>${(window.BUDGET_CONFIG || {}).googleClientId ? '<p class="help">✅ Identifiant intégré à l’application (fichier config.js).</p>' : ''}
    <label class="chk"><input type="checkbox" ${st.driveAuto ? 'checked' : ''} onchange="A.setDriveAuto(this.checked)"> Synchroniser automatiquement avec Google Drive après chaque modification</label>
    <p class="help" id="sync-state">${syncStateText()}</p>
    <p class="help">Le fichier <b>${DRIVE_DATA}</b> du dossier « ${DRIVE_FOLDER} » de ton Drive devient la copie de référence. Google redemande la connexion environ une fois par heure : un bandeau « Synchroniser » apparaît alors sur l’accueil.</p>
    <p class="help">Dernière sauvegarde : ${st.lastBackup ? new Date(st.lastBackup).toLocaleString('fr-FR') : 'jamais'}</p>
    <div id="drive-status" class="help"></div>
    <div class="btns"><button class="btn" onclick="A.backup()">☁️ Sauvegarder</button><button class="btn ghost" onclick="A.restore()">⤓ Restaurer</button></div>
    <p class="help">L’app n’a accès qu’au dossier « ${DRIVE_FOLDER} » qu’elle crée dans ton Drive.</p></div></div>`;
  h += `<div class="section"><details ${dirHandle ? 'open' : ''}><summary class="help" style="font-size:14px">Dossier du téléphone (expérimental, ne fonctionne pas sur tous les téléphones)</summary><div class="list" style="padding:4px 14px 14px;margin-top:8px">
    <p class="help">Choisis un dossier du téléphone (par exemple Documents › BudgetHebdo) : l’application y enregistre toute seule le fichier <b>${FILE_NAME}</b> et les photos des tickets, après chaque modification.</p>
    <p class="help" id="file-status">${fileStatusText()}</p>
    <div class="btns">${fileSupported() ? `<button class="btn" onclick="A.fileChoose()">📁 ${dirHandle ? 'Changer de dossier' : 'Choisir un dossier'}</button>` : ''}${dirHandle && fileState === 'locked' ? `<button class="btn" onclick="A.fileUnlock()">🔓 Autoriser l’écriture</button>` : ''}${dirHandle ? `<button class="btn ghost" onclick="A.fileTest()">🧪 Tester l’écriture</button><button class="btn ghost" onclick="A.fileLoad()">⤓ Recharger depuis le dossier</button>` : ''}</div>
    <details style="margin-top:10px"><summary class="help">Journal technique (à me copier en cas de souci)</summary><pre id="file-log" style="white-space:pre-wrap;font-size:12px;margin:6px 0 0">${esc(fileLog.join('\n') || 'Rien pour l’instant.')}</pre></details>
    ${dirHandle ? `<div class="btns"><button class="btn ghost block" onclick="A.fileStop()">Ne plus utiliser ce dossier</button></div>` : ''}</div></details></div>`;
  h += `<div class="section"><h2>Fichier de secours</h2><div class="list" style="padding:4px 14px 14px">
    <p class="help">Exporte toutes tes données (photos comprises) dans un fichier, sans passer par Google.</p>
    <div class="btns"><button class="btn ghost" onclick="A.exportFile()">Exporter</button><label class="btn ghost">Importer<input type="file" accept="application/json,.json" hidden onchange="A.importFile(this.files[0])"></label></div></div></div>`;
  h += `<div class="section">${deferredInstall ? `<button class="btn block" onclick="A.install()">📲 Installer l’application</button>` : ''}<button class="btn ghost block" onclick="A.checkUpdate()">🔄 Vérifier les mises à jour</button><p class="help" style="text-align:center">Budget Hebdo v${APP_VERSION} · ${S.expenses.length} dépenses enregistrées</p></div>`;
  return h;
}

/* ---------- Analyse : graphiques et exports ----------
   Couleurs des catégories : palette catégorielle validée (contraste ≥ 3:1 sur les cartes sombres, séparation daltoniens),
   attribuée dans l'ordre FIXE des catégories (une catégorie garde sa couleur), « Autres » en gris au-delà de 8. */
const PAL_DARK = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#0ca30c', '#9085e9', '#e66767'];
const PAL_LIGHT = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'];
const palette = () => document.documentElement.dataset.theme === 'light' ? PAL_LIGHT : PAL_DARK;
const catColor = id => { const i = S.categories.findIndex(c => c.id === id); return i >= 0 && i < 8 ? palette()[i] : '#8a9a9e'; };
const SER = { avail: () => palette()[0], spent: () => palette()[1] }; // disponible = bleu, dépensé = orange
ui.ana = { p: 'month', ym: null, from: null, to: null };
const PERIODS = [['month', 'Mois'], ['3m', '3 mois'], ['year', '12 mois'], ['custom', 'Dates libres']];
function anaRange(a) {
  a = a || ui.ana; const ym = a.ym || curYm();
  if (a.p === 'custom') { const A = a.from || cycleStart(ym), B = a.to || today(); return { A, B, months: monthsBetween(cycleOf(A), cycleOf(B)), label: `du ${fdate(A, { day: 'numeric', month: 'short', year: 'numeric' })} au ${fdate(B, { day: 'numeric', month: 'short', year: 'numeric' })}` }; }
  const n = { month: 1, '3m': 3, year: 12 }[a.p], y0 = addMonths(ym, -(n - 1));
  return { A: cycleStart(y0), B: cycleEnd(ym), months: monthsBetween(y0, ym), label: n === 1 ? fmonth(ym) + (cycleDay() > 1 ? ' · ' + cycleLabel(ym) : '') : `${fmonth(y0)} → ${fmonth(ym)}` };
}
function monthsBetween(a, b) { const out = []; for (let m = a; m <= b && out.length < 60; m = addMonths(m, 1)) out.push(m); return out; }
function prevRange(r) {
  if (ui.ana.p === 'custom') { const len = Math.round((parseD(r.B) - parseD(r.A)) / 864e5) + 1; return anaRange({ p: 'custom', from: addDays(r.A, -len), to: addDays(r.A, -1) }); }
  const n = r.months.length; return anaRange({ p: ui.ana.p, ym: addMonths(r.months[n - 1], -n) });
}
/* Toutes les données d'une période (dépenses depuis le début du suivi uniquement) */
function anaData(r) {
  const A = r.A > S.settings.startDate ? r.A : S.settings.startDate, B = r.B;
  const exps = S.expenses.filter(e => e.date >= A && e.date <= B);
  const spent = exps.reduce((s, e) => s + e.amount, 0);
  const byCat = {}; exps.forEach(e => byCat[e.categoryId] = (byCat[e.categoryId] || 0) + e.amount);
  const shops = {}; exps.forEach(e => { const label = (e.note || catOf(e.categoryId).name).trim(); const k = compact(label) || label; const o = shops[k] = shops[k] || { label, n: 0, v: 0, cat: e.categoryId }; o.n++; o.v += e.amount; });
  const months = r.months.filter(ym => ym >= startYm()).map(ym => {
    let rev = 0, ch = 0, sav = 0, sp = 0;
    for (let d = cycleStart(ym); d <= cycleEnd(ym); d = addDays(d, 1)) { if (d < S.settings.startDate) continue; const k = dayIdx(d, ym); rev += incomeOn(d); ch -= chargeDaily(ym)[k]; sav -= savingDaily(ym)[k]; sp += allSpentOn(d); }
    return { ym, rev, ch, sav, avail: rev - ch - sav, spent: sp };
  });
  const end = B < today() ? B : today(), days = A > end ? 0 : Math.round((parseD(end) - parseD(A)) / 864e5) + 1;
  return { A, B, exps, spent, byCat, shops: Object.values(shops).sort((a, b) => b.v - a.v), months, days };
}
/* Épargne par ligne sur une période : chaque virement mensuel sous son nom, exceptionnelles, retours */
function anaSavings(r) {
  const groups = {}, add = (k, label, v, ico) => { const g = groups[k] = groups[k] || { label, v: 0, ico }; g.v += v; };
  r.months.filter(ym => ym >= startYm()).forEach(ym => savItems(ym).forEach(i => {
    if (i.sav === 'fixed') { const l = savLines().find(x => x.id === savLineOf(i)); const name = l ? l.name : i.name; add('f|' + savLineOf(i), name, i.amount, /invest/i.test(name) ? '📈' : '🐷'); }
    else if (i.sav === 'extra') add('x', 'Épargne exceptionnelle', i.amount, '⭐');
    else add('b', 'Retours d’épargne', -i.amount, '↩️');
  }));
  const list = Object.entries(groups).sort((a, b) => (a[0][0] === 'b') - (b[0][0] === 'b') || b[1].v - a[1].v).map(([k, g]) => ({ k, ...g }));
  return { list, total: list.reduce((s, g) => s + g.v, 0), out: list.reduce((s, g) => s + Math.max(0, g.v), 0) };
}
/* Petits outils SVG */
const svgEsc = esc;
function barPath(x, y, w, h, r) { if (h <= 0) return ''; r = Math.min(r, w / 2, h); return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`; }
function donut(parts, total) {
  const R = 62, W = 24, C = 2 * Math.PI * R; let off = 0, h = '';
  parts.forEach((p, i) => { const len = p.v / total * C, gap = parts.length > 1 ? Math.min(2, len / 2) : 0;
    h += `<circle class="mk" data-tip="${svgEsc(p.label)} : ${fmt(p.v)} (${Math.round(p.v / total * 100)} %)" cx="80" cy="80" r="${R}" fill="none" stroke="${p.color}" stroke-width="${W}" stroke-dasharray="${Math.max(0.1, len - gap)} ${C}" stroke-dashoffset="${-off}" transform="rotate(-90 80 80)"/>`; off += len; });
  return `<svg viewBox="0 0 160 160" class="donut" role="img" aria-label="Répartition des dépenses par catégorie">${h}<text x="80" y="76" text-anchor="middle" class="d-lbl">Total</text><text x="80" y="96" text-anchor="middle" class="d-val">${fmt(total)}</text></svg>`;
}
/* Barres groupées : 2 séries (disponible / dépensé), une seule échelle */
function bars(groups, aria) {
  const W = 320, H = 170, top = 10, bottom = 24, left = 4, right = 4, ih = H - top - bottom;
  const max = Math.max(1, ...groups.flatMap(g => [g.a, g.b]));
  const gw = (W - left - right) / groups.length, bw = Math.max(3, Math.min(16, gw * 0.32));
  let h = `<line x1="${left}" x2="${W - right}" y1="${top + ih}" y2="${top + ih}" class="axis"/>`;
  [0.5, 1].forEach(f => h += `<line x1="${left}" x2="${W - right}" y1="${top + ih * (1 - f)}" y2="${top + ih * (1 - f)}" class="grid"/>`);
  groups.forEach((g, i) => {
    const cx = left + gw * i + gw / 2, ha = Math.max(0, g.a) / max * ih, hb = Math.max(0, g.b) / max * ih;
    h += `<rect class="hit" x="${left + gw * i}" y="${top}" width="${gw}" height="${ih + bottom}" data-tip="${svgEsc(g.tip)}"/>`;
    h += `<path d="${barPath(cx - bw - 1, top + ih - ha, bw, ha, 4)}" fill="${SER.avail()}" pointer-events="none"/>`;
    h += `<path d="${barPath(cx + 1, top + ih - hb, bw, hb, 4)}" fill="${SER.spent()}" pointer-events="none"/>`;
    if (groups.length <= 14 || i % 2 === 0) h += `<text x="${cx}" y="${H - 7}" text-anchor="middle" class="x-lbl">${svgEsc(g.x)}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" class="bars" role="img" aria-label="${svgEsc(aria)}">${h}</svg>`;
}
const legend2 = (a, b) => `<div class="legend"><span><i style="background:${SER.avail()}"></i>${a}</span><span><i style="background:${SER.spent()}"></i>${b}</span></div>`;
const pctTxt = (v, ref) => !ref ? '' : (v >= ref ? '+' : '−') + Math.abs(Math.round((v - ref) / ref * 100)) + ' %';

function viewAnalysis() {
  const r = anaRange(), d = anaData(r), pr = prevRange(r), dp = anaData(pr);
  let h = `<header class="topbar">${ui.ana.p !== 'custom' ? `<button class="nav-btn noprint" onclick="A.anaMove(-1)">‹</button>` : '<span class="nav-spacer"></span>'}<div class="tb-mid"><div class="wk-title">Analyse</div><div class="wk-sub cap">${esc(r.label)}</div></div>${ui.ana.p !== 'custom' ? `<button class="nav-btn noprint" onclick="A.anaMove(1)">›</button>` : '<span class="nav-spacer"></span>'}</header>
    <div class="print-head"><b>Budget Hebdo — Analyse</b><br>${esc(r.label)} · édité le ${fdate(today(), { day: 'numeric', month: 'long', year: 'numeric' })}</div>
    <div class="seg noprint">${PERIODS.map(([k, l]) => `<button class="${ui.ana.p === k ? 'on' : ''}" onclick="A.anaPeriod('${k}')">${l}</button>`).join('')}</div>`;
  if (ui.ana.p === 'custom') h += `<div class="section noprint"><div class="list" style="padding:4px 14px"><div class="two"><label class="f"><span>Du</span><input type="date" value="${r.A}" onchange="A.anaDates(this.value,null)"></label><label class="f"><span>Au</span><input type="date" value="${r.B}" onchange="A.anaDates(null,this.value)"></label></div></div></div>`;
  if (r.B < S.settings.startDate) return h + `<div class="section"><div class="empty">Cette période est avant le début du suivi (${fshort(S.settings.startDate)}).</div></div>`;
  // Chiffres clés
  const perWeek = d.days ? d.spent / d.days * 7 : 0, sav = d.months.reduce((s, m) => s + m.sav, 0), avail = d.months.reduce((s, m) => s + m.avail, 0);
  const inc = S.categories.map(c => ({ c, v: (d.byCat[c.id] || 0) - (dp.byCat[c.id] || 0) })).filter(x => dp.spent && x.v > 0).sort((a, b) => b.v - a.v)[0];
  h += `<div class="kpis">
    <div class="kpi"><small>Dépensé</small><b>${fmt(d.spent)}</b><em>${dp.spent ? pctTxt(d.spent, dp.spent) + ' vs période précédente' : '&nbsp;'}</em></div>
    <div class="kpi"><small>Moyenne / semaine</small><b>${fmt(perWeek)}</b><em>${d.days ? '≈ ' + fmt(d.spent / d.days) + ' par jour' : '&nbsp;'}</em></div>
    <div class="kpi"><small>Disponible (mois)</small><b>${fmt(avail)}</b><em>${r.months.length > 1 || ui.ana.p === 'custom' ? 'mois budgétaires entiers' : 'revenus − charges − épargne'}</em></div>
    <div class="kpi"><small>Épargne réelle</small><b class="${sav < 0 ? 'neg' : 'pos'}">${fmt(sav)}</b><em>${inc ? '↑ ' + esc(inc.c.name) + ' +' + fmt(inc.v) : '&nbsp;'}</em></div></div>`;
  // Camembert par catégorie
  h += `<div class="section"><h2>Dépenses par catégorie</h2>`;
  if (!d.spent) h += `<div class="empty">Aucune dépense sur cette période.</div>`;
  else {
    const cats = Object.entries(d.byCat).map(([id, v]) => ({ id, v, label: catOf(id).name, icon: catOf(id).icon, color: catColor(id), idx: S.categories.findIndex(c => c.id === id) }));
    const main = cats.filter(c => c.idx >= 0 && c.idx < 8).sort((a, b) => a.idx - b.idx), other = cats.filter(c => !(c.idx >= 0 && c.idx < 8));
    if (other.length) main.push({ id: 'other', v: other.reduce((s, c) => s + c.v, 0), label: 'Autres', icon: '•', color: '#8a9a9e' });
    const sorted = main.slice().sort((a, b) => b.v - a.v);
    h += `<div class="chart-card">${donut(main, d.spent)}<div class="tip" aria-live="polite">Touche une part pour voir le détail</div>
      <div class="list">${sorted.map(c => `<div class="row"><span class="sw" style="background:${c.color}"></span><div class="mid"><div>${c.icon || ''} ${esc(c.label)}</div><small>${Math.round(c.v / d.spent * 100)} %${dp.byCat[c.id] ? ' · ' + pctTxt(c.v, dp.byCat[c.id]) + ' vs précédente' : ''}</small></div><div class="amt">${fmt(c.v)}</div></div>`).join('')}</div></div>`;
  }
  h += `</div>`;
  // Barres par semaine (périodes courtes) — budget de la semaine sans report
  const span = Math.round((parseD(d.B) - parseD(d.A)) / 864e5) + 1;
  if (span <= 100 && d.A <= d.B) {
    const groups = [];
    for (let m = mondayOf(d.A); m <= d.B; m = addDays(m, 7)) { let b = 0, s = 0; for (let i = 0; i < 7; i++) { const x = addDays(m, i); if (x < d.A || x > d.B) continue; b += dayBudget(x) + spreadOn(x); s += allSpentOn(x); } const w = isoWeek(m).w; groups.push({ x: 'S' + w, a: b, b: s, tip: `S${w} (${fshort(m)} → ${fshort(addDays(m, 6))}) : budget ${fmt(b)} · dépensé ${fmt(s)}${s > b ? ' · dépassé de ' + fmt(s - b) : ''}` }); }
    h += `<div class="section"><h2>Budget et dépenses par semaine</h2><div class="chart-card">${legend2('Budget de la semaine', 'Dépensé')}${bars(groups, 'Budget et dépenses par semaine')}<div class="tip" aria-live="polite">Touche une semaine pour voir le détail</div><p class="help">Budget de la semaine sans le report des semaines précédentes.</p></div></div>`;
  }
  // Barres par mois
  if (d.months.length) {
    const groups = d.months.map(m => ({ x: fdate(m.ym + '-01', { month: 'short' }).replace('.', ''), a: m.avail, b: m.spent, tip: `${fmonth(m.ym)} : disponible ${fmt(m.avail)} · dépensé ${fmt(m.spent)} · reste ${fmt(m.avail - m.spent)}` }));
    h += `<div class="section"><h2>Mois par mois</h2><div class="chart-card">${d.months.length > 1 ? legend2('Disponible', 'Dépensé') + bars(groups, 'Disponible et dépensé par mois') + '<div class="tip" aria-live="polite">Touche un mois pour voir le détail</div>' : ''}
      <div class="tbl-wrap"><table class="weeks ana-tbl"><tr><th>Mois</th><th>Revenus</th><th>Charges</th><th>Épargne</th><th>Dépensé</th><th>Reste</th></tr>${d.months.map(m => `<tr><td class="cap"><b>${fdate(m.ym + '-01', { month: 'short', year: '2-digit' })}</b></td><td>${fmt(m.rev)}</td><td>${fmt(m.ch)}</td><td>${fmt(m.sav)}</td><td>${fmt(m.spent)}</td><td class="${m.avail - m.spent < 0 ? 'neg' : 'pos'}"><b>${fmt(m.avail - m.spent)}</b></td></tr>`).join('')}</table></div></div></div>`;
  }
  // Épargne et investissement, ligne par ligne
  const as = anaSavings(r);
  if (as.list.length) h += `<div class="section"><h2>Épargne et investissement</h2><div class="list">${as.list.map(g => `<div class="row"><span class="ico">${g.ico}</span><div class="mid"><div>${esc(g.label)}</div>${g.v > 0 && as.out > 0 ? `<small>${Math.round(g.v / as.out * 100)} % de ce qui a été mis de côté</small>` : ''}</div><div class="amt ${g.v < 0 ? 'neg' : 'pos'}">${g.v < 0 ? '−' + fmt(-g.v) : fmt(g.v)}</div></div>`).join('')}<div class="row total-row"><span class="ico">=</span><div class="mid"><div>Épargne réelle de la période</div></div><div class="amt ${as.total < 0 ? 'neg' : 'pos'}">${fmt(as.total)}</div></div></div></div>`;
  // Commerçants
  if (d.shops.length) h += `<div class="section"><h2>Où part l’argent</h2><div class="list">${d.shops.slice(0, 8).map((o, i) => `<div class="row"><span class="ico">${i + 1}</span><div class="mid"><div>${esc(o.label)}</div><small>${o.n} achat${o.n > 1 ? 's' : ''} · ${esc(catOf(o.cat).name)} · ${Math.round(o.v / d.spent * 100)} %</small></div><div class="amt">${fmt(o.v)}</div></div>`).join('')}</div></div>`;
  h += `<div class="section noprint"><h2>Exporter</h2><div class="btns"><button class="btn" onclick="A.anaPdf()">📄 Rapport PDF</button><button class="btn" onclick="A.anaCsv()">📊 Export CSV</button></div><p class="help">PDF : choisis « Enregistrer au format PDF » comme imprimante. CSV : tu choisis les dates, puis tu le télécharges ou tu l’envoies sur Google Drive (dossier « ${DRIVE_FOLDER} › Exports ») ; il s’ouvre dans Excel ou Google Sheets.</p></div>`;
  return h;
}
/* Toucher un élément d'un graphique : son détail s'affiche sous le graphique */
document.addEventListener('click', e => { const m = e.target.closest && e.target.closest('[data-tip]'); if (!m) return; const card = m.closest('.chart-card'); if (!card) return; card.querySelectorAll('.sel').forEach(x => x.classList.remove('sel')); m.classList.add('sel'); const t = card.querySelector('.tip'); if (t) t.textContent = m.dataset.tip; });
const CARD_DELAY = 2; // une dépense par carte est en général débitée 2 jours après l'achat
/* CSV d'une période (dates libres) : dépenses, catégories, épargne, récapitulatif par mois budgétaire */
function csvBuild(r) {
  const d = anaData(r), q = v => { v = String(v ?? ''); return /[;"\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const L = [['Budget Hebdo — export', r.label], [], ['Dépenses'], ['Date', 'Montant (F CFP)', 'Catégorie', 'Description', 'Étalée sur le mois', 'Photo']];
  d.exps.slice().sort((a, b) => a.date.localeCompare(b.date)).forEach(e => L.push([e.date.split('-').reverse().join('/'), e.amount, catOf(e.categoryId).name, e.note || '', e.spread ? 'oui' : '', e.photoId ? 'oui' : '']));
  L.push(['Total', d.spent]);
  // Tous les mouvements datés, pour le rapprochement avec le relevé bancaire (une ligne par mouvement, + = entrée, − = sortie)
  L.push([], ['Mouvements pour rapprochement bancaire (+ entrée, − sortie)'], ['Date (application)', 'Débit estimé', 'Type', 'Libellé', 'Catégorie', 'Montant (F CFP)', 'Remarque']);
  const fr = x => x.split('-').reverse().join('/'), mv = [];
  d.exps.forEach(e => mv.push([e.date, addDays(e.date, CARD_DELAY), e.spread ? 'Dépense étalée' : 'Dépense', e.note || catOf(e.categoryId).name, catOf(e.categoryId).name, -e.amount, 'carte : débit en général à J+' + CARD_DELAY]));
  S.monthItems.filter(i => i.date >= d.A && i.date <= d.B && ['income', 'charge', 'saving'].includes(i.kind)).forEach(i => {
    if (i.kind === 'income') mv.push([i.date, i.date, 'Revenu', i.name, '', i.amount, i.auto ? 'montant habituel (fixe)' : 'montant saisi']);
    else if (i.kind === 'charge') { const t = i.plan ? 'Échéance' : i.bill ? 'Facture' : i.auto ? 'Charge fixe' : 'Charge ponctuelle'; mv.push([i.date, i.date, t, i.name, '', -i.amount, i.bill || i.dday ? 'date de prélèvement saisie' : 'jour de prélèvement non précisé : date = début du mois budgétaire']); }
    else mv.push([i.date, i.date, i.sav === 'back' ? 'Retour d’épargne' : i.sav === 'extra' ? 'Épargne exceptionnelle' : 'Virement d’épargne', i.name, '', i.sav === 'back' ? i.amount : -i.amount, '']);
  });
  mv.sort((a, b) => a[0].localeCompare(b[0])).forEach(m => L.push([fr(m[0]), fr(m[1]), m[2], m[3], m[4], m[5], m[6]]));
  L.push(['Total des mouvements', '', '', '', '', mv.reduce((t, m) => t + m[5], 0)]);
  L.push([], ['Par catégorie'], ['Catégorie', 'Montant (F CFP)', 'Part (%)']);
  Object.entries(d.byCat).sort((a, b) => b[1] - a[1]).forEach(([id, v]) => L.push([catOf(id).name, v, Math.round(v / d.spent * 100)]));
  const as = anaSavings(r); if (as.list.length) { L.push([], ['Épargne et investissement'], ['Ligne', 'Montant (F CFP)']); as.list.forEach(g => L.push([g.label, g.v])); L.push(['Épargne réelle', as.total]); }
  L.push([], ['Récapitulatif par mois budgétaire'], ['Mois', 'Période', 'Revenus', 'Charges', 'Épargne nette', 'Disponible', 'Dépensé', 'Reste']);
  d.months.forEach(m => L.push([fmonth(m.ym), cycleStart(m.ym).split('-').reverse().join('/') + ' – ' + cycleEnd(m.ym).split('-').reverse().join('/'), m.rev, m.ch, m.sav, m.avail, m.spent, m.avail - m.spent]));
  const txt = '﻿' + L.map(row => row.map(q).join(';')).join('\r\n');
  return { name: `budget-hebdo-${d.A}-au-${d.B}.csv`, blob: new Blob([txt], { type: 'text/csv;charset=utf-8' }) };
}
function csvExport(r) {
  const { name, blob } = csvBuild(r || anaRange());
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); toast('Fichier ' + name + ' enregistré dans Téléchargements', 4000);
}
/* Envoi du CSV dans « Budget Hebdo / Exports » sur Google Drive (remplace un fichier du même nom) */
async function csvToDrive(r) {
  const { name, blob } = csvBuild(r);
  const folder = await gFolder(), dir = await gSubFolder(folder, DRIVE_EXPORTS);
  const ex = await gFind(`name='${name}' and '${dir}' in parents and trashed=false`);
  await gUpload(ex ? { name } : { name, mimeType: 'text/csv', parents: [dir] }, blob, ex && ex.id);
  return name;
}

/* ---------- Feuille modale ---------- */
function sheet(html) { const s = $('#sheet'); const wasOpen = !s.classList.contains('hidden'); s.querySelector('.sheet-body').innerHTML = html; prettySelects(s); s.classList.remove('hidden'); document.body.style.overflow = 'hidden'; if (!wasOpen) history.pushState({ sheet: 1 }, ''); }
function closeSheet(fromHistory) { const s = $('#sheet'); if (s.classList.contains('hidden')) return; s.classList.add('hidden'); document.body.style.overflow = ''; if (fromHistory !== true && history.state && history.state.sheet) { ignorePop = true; history.back(); } }
$('#sheet .sheet-bg').onclick = closeSheet;

/* Formulaire générique */
function form(title, fields, vals, onSave, onDelete) {
  let h = `<h3>${esc(title)}</h3><form id="gf">`;
  fields.forEach(f => {
    const v = vals[f.k] ?? '';
    if (f.t === 'chk') h += `<label class="chk"><input type="checkbox" name="${f.k}" ${v ? 'checked' : ''}> ${esc(f.l)}</label>`;
    else if (f.t === 'select') h += `<label class="f"><span>${esc(f.l)}</span><select name="${f.k}">${f.o.map(o => `<option value="${o.v}" ${o.v === v ? 'selected' : ''}>${esc(o.l)}</option>`).join('')}</select></label>`;
    else if (f.t === 'money') h += `<label class="f"><span>${esc(f.l)}</span><input class="amount" name="${f.k}" inputmode="numeric" value="${v === '' ? '' : v}" placeholder="0"></label>`;
    else h += `<label class="f"><span>${esc(f.l)}</span><input name="${f.k}" type="${f.t || 'text'}" value="${esc(v)}" ${f.ph ? `placeholder="${esc(f.ph)}"` : ''}></label>`;
    if (f.help) h += `<p class="help">${f.help}</p>`;
  });
  h += `<div class="btns"><button type="submit" class="btn">Enregistrer</button><button type="button" class="btn ghost" onclick="closeSheet()">Annuler</button></div>
    ${onDelete ? `<div class="btns"><button type="button" class="btn danger block" id="gf-del">Supprimer</button></div>` : ''}</form>`;
  sheet(h);
  const el = $('#gf');
  el.onsubmit = e => {
    e.preventDefault(); const out = {};
    fields.forEach(f => { const i = el.elements[f.k]; out[f.k] = f.t === 'chk' ? i.checked : f.t === 'money' ? toInt(i.value) : i.value.trim(); });
    if (onSave(out) !== false) { closeSheet(); render(); }
  };
  if (onDelete) $('#gf-del').onclick = () => { if (confirm('Supprimer définitivement ?')) { onDelete(); closeSheet(); render(); } };
}

/* ---------- Photos : compression & OCR ---------- */
async function loadImg(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { return await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); }); }
}
function drawScaled(img, max, gray) {
  const w = img.width, h = img.height, k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext('2d'); if (gray) x.filter = 'grayscale(1) contrast(1.4)'; x.drawImage(img, 0, 0, c.width, c.height); return c;
}
const toBlob = (c, q) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
/* Photo conservée : 1280 px max, JPEG, visée < 250 Ko */
async function compress(img) {
  const c = drawScaled(img, 1280); let q = 0.7, b = await toBlob(c, q);
  while (b.size > 250000 && q > 0.35) { q -= 0.1; b = await toBlob(c, q); }
  return b;
}
let tessLoading;
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Chargement impossible : ' + src)); document.head.appendChild(s); }); }
/* Lecture du ticket. Passe 1 : mise en page automatique. Si le montant ou la date manquent,
   passe 2 en « bloc unique » (lit mieux certaines lignes) et on complète les trous. */
async function ocrReceipt(img, anchor, onProgress) {
  if (!window.Tesseract) { tessLoading = tessLoading || loadScript(TESSERACT_URL); await tessLoading; }
  let pass = 1;
  const worker = await Tesseract.createWorker('fra', 1, { ...TESS_OPTS, logger: m => m.status === 'recognizing text' && onProgress && onProgress(pass, Math.round(m.progress * 100)) });
  try {
    const canvas = drawScaled(img, 1800, true);
    // Modes de lecture : 4 = une colonne (tickets), 6 = bloc unique, 3 = automatique. On s'arrête dès que tout est trouvé et le montant sûr.
    let r = null, text = '';
    for (const mode of ['4', '6', '3']) {
      await worker.setParameters({ tessedit_pageseg_mode: mode });
      const t = (await worker.recognize(canvas)).data.text || '';
      const x = parseReceipt(t, anchor);
      text += (text ? '\n—— lecture ' + pass + ' ——\n' : '') + t;
      if (!r) r = x;
      else {
        if ((x.amountQ ?? -1) > (r.amountQ ?? -1)) { r.amount = x.amount; r.amountQ = x.amountQ; r.amountSure = x.amountSure; r.fromItems = x.fromItems; }
        if ((x.storeQ || 0) > (r.storeQ || 0)) { r.store = x.store; r.storeQ = x.storeQ; if (x.categoryId) r.categoryId = x.categoryId; }
        ['date'].forEach(k => { if (!r[k] && x[k]) r[k] = x[k]; });
        if (!r.categoryId && x.categoryId) r.categoryId = x.categoryId;
      }
      if (r.amount && r.amountSure && r.date && r.store && (r.storeQ === 2 || pass >= 2)) break;
      pass++;
    }
    r.rawStore = r.store; applyAliases(r);
    return { r, text };
  } finally { worker.terminate(); }
}
/* Mémoire des corrections : si tu corriges le nom ou la catégorie trouvés, l'app s'en souvient pour la prochaine fois */
function applyAliases(r) {
  if (!r.store) return;
  const a = (S.settings.aliases || []).find(x => fuzzyMatch(r.store, x.ocr) || fuzzyMatch(r.store, x.name) || compact(r.store) === compact(x.ocr));
  if (a) { r.store = a.name; if (a.categoryId && S.categories.some(c => c.id === a.categoryId)) r.categoryId = a.categoryId; }
}
function learnAlias(ocrStore, name, categoryId) {
  if (!ocrStore || !name || compact(name).length < 3) return;
  const list = S.settings.aliases = S.settings.aliases || [];
  const i = list.findIndex(x => compact(x.ocr) === compact(ocrStore) || compact(x.name) === compact(name));
  const item = { ocr: ocrStore, name, categoryId };
  if (i >= 0) list[i] = item; else list.push(item);
  if (list.length > 200) list.shift();
  saveSettings();
}
/* Extraction montant / date / magasin / catégorie depuis le texte du ticket */
function parseNumbers(line) {
  line = line.replace(/[\d ,.]+\s*%/g, " "); // les pourcentages ne sont pas des montants
  const out = []; const re = /\d{1,3}(?:[ . ]\d{3})+(?!\d)|\d+(?:[,.]\d{1,2})?(?!\d)/g; let m;
  while ((m = re.exec(line))) {
    const s = m[0]; let n;
    if (/^\d{1,3}([ . ]\d{3})+$/.test(s)) n = parseInt(s.replace(/[ . ]/g, ''), 10);
    else n = Math.round(parseFloat(s.replace(',', '.')));
    if (n > 0 && n < 1000000) out.push(n); // au-delà d'un million : numéro (carte, contrat), pas un montant
  }
  return out;
}
/* Recherche de la date d'achat : tolère les erreurs de lecture (O/0, l/1, espaces),
   les formats 10/11/2026, 10-11-26, 10.11.26, 2026-11-10 et « 10 nov. 2026 ».
   On garde de préférence une date suivie d'une heure, de moins de 2 mois (jamais dans le futur). */
const MOIS = { jan: 1, fev: 2, fév: 2, mar: 3, avr: 4, mai: 5, juin: 6, juil: 7, aou: 8, aoû: 8, sep: 9, oct: 10, nov: 11, dec: 12, déc: 12 };
function findDate(text, anchor) {
  const t = text.replace(/(?<=\d)[oO](?=\d|[\/.-])|(?<=[\/.-])[oO]/g, '0').replace(/(?<=\d|[\/.-])[lI|](?=\d)|(?<=\d)[lI|]/g, '1');
  // anchor = jour de la prise de photo : le ticket date en général de ce jour-là ou de 1 à 2 jours avant
  const max = anchor && anchor <= today() ? anchor : today(), min = addDays(max, -62), cands = [];
  const ok = (y, m, d) => {
    y = +y; m = +m; d = +d; if (y < 100) y += 2000;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const s = `${y}-${pad(m)}-${pad(d)}`; const dt = parseD(s);
    if (isNaN(dt) || dt.getUTCDate() !== d) return null;
    return s >= min && s <= max ? s : null;
  };
  let m; const re1 = /(\d{1,2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{4}|\d{2})(?!\d)/g;
  while ((m = re1.exec(t))) {
    const timed = /^\s*\d{1,2}\s*[:hH]\s*\d{2}/.test(t.slice(m.index + m[0].length, m.index + m[0].length + 12));
    cands.push([m.index, ok(m[3], m[2], m[1]), timed]);
    // jour à un seul chiffre : souvent un chiffre perdu à la lecture (« 2/11 » pour « 12/11 ») → on essaie 1x, 2x, 3x
    if (m[1].length === 1) ['1', '2', '3'].forEach(p => cands.push([m.index, ok(m[3], m[2], p + m[1]), timed]));
  }
  const re2 = /(20\d{2})-(\d{2})-(\d{2})/g;
  while ((m = re2.exec(t))) cands.push([m.index, ok(m[1], m[2], m[3])]);
  const re3 = /(\d{1,2})\s*(jan\w*|f[ée]v\w*|mar\w*|avr\w*|mai|juin|juil\w*|ao[uû]\w*|sep\w*|oct\w*|nov\w*|d[ée]c\w*)\.?\s*(\d{4}|\d{2})?/gi;
  while ((m = re3.exec(t))) {
    const k = m[2].toLowerCase(); const mo = MOIS[k.slice(0, 4)] || MOIS[k.slice(0, 3)];
    let y = m[3] || max.slice(0, 4); let s = ok(y, mo, m[1]);
    if (!s && !m[3]) s = ok(+y - 1, mo, m[1]);
    cands.push([m.index, s]);
  }
  const good = cands.filter(c => c[1]).sort((a, b) => (b[2] ? 1 : 0) - (a[2] ? 1 : 0) || b[1].localeCompare(a[1]));
  if (good.length) {
    const near = good.filter(c => c[1] >= addDays(max, -10)); // de préférence une date proche de la photo
    return (near.length ? near : good)[0][1];
  }
  return damagedDate(text, addDays(max, -10), max);
}
/* Date abîmée par la lecture (ex. « 10/1142026 », « 10/PV2026 », « to/fly2026 », « 10/1/2026 ») :
   on lit le jour, on tente le mois lu, sinon on retient le mois en cours ou le précédent (ticket récent). */
function damagedDate(text, min, max) {
  const out = [];
  for (const tok of text.split(/\s+/)) {
    if (!/20\d{0,2}$/.test(tok) || tok.length < 6 || tok.length > 12) continue;
    const t = tok.replace(/[oO]/g, '0').replace(/[tlIi|]/g, '1');
    const clean = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if (clean && `${clean[3]}-${pad(+clean[2])}-${pad(+clean[1])}` > max) continue; // date nette mais future : on n'invente rien
    const dm = t.match(/^(\d{1,2})\D/) || t.match(/^(\d{2})/); if (!dm) continue;
    const day = +dm[1]; if (day < 1 || day > 31) continue;
    const ym = t.match(/(20\d{2}|202)$/); let year = ym[1].length === 4 ? +ym[1] : +max.slice(0, 4);
    const mid = t.slice(dm[1].length, t.length - ym[1].length).replace(/\D/g, '');
    const tries = [];
    if (mid.length >= 2 && +mid.slice(0, 2) >= 1 && +mid.slice(0, 2) <= 12) tries.push(+mid.slice(0, 2));
    else if (mid.length >= 1 && +mid[0] >= 1) tries.push(+mid[0]);
    const cm = +max.slice(5, 7); tries.push(cm, cm === 1 ? 12 : cm - 1);
    for (const m of tries) {
      const y = (m === 12 && cm === 1) ? year - 1 : year;
      const s = `${y}-${pad(m)}-${pad(day)}`; const d = parseD(s);
      if (!isNaN(d) && d.getUTCDate() === day && s >= min && s <= max) { out.push(s); break; }
    }
  }
  return out.length ? out.sort().pop() : null;
}
/* Enseignes connues (Nouvelle-Calédonie) : servent à reconnaître le magasin malgré les erreurs de lecture.
   Les mots-clés des catégories (Réglages) sont aussi utilisés. */
const SHOPS = ['Carrefour Market', 'Carrefour', 'Champion', 'Géant Casino', 'Casino', 'Super U', 'Hyper U', 'Leader Price', 'Korail',
  'Johnston', 'Ballande', 'Auchan', 'Pacific Energy', 'Helia', 'Total', 'Mobil', 'Pharmacie', 'Mr Bricolage', 'Bricorama', 'Pacific Food', 'Discount'];
/* Stations-service connues : classées d'office en Carburant */
const FUEL = ['Helia', 'Pacific Energy', 'Total', 'Mobil', 'Shell', 'Station'];
const foodCat = name => name && /(aliment|market|superette|sup[ée]rette|[ée]picerie|supermarch|hypermarch|auchan)/i.test(name) ? S.categories.find(c => /courses|alimentation/i.test(c.name)) : null;
const fuelCat = name => name && FUEL.some(f => fuelMatch(name, f)) ? S.categories.find(c => /carburant|essence/i.test(c.name)) : null;
const fuelMatch = (a, b) => fuzzyMatch(a, b) !== null && fuzzyMatch(a, b) !== undefined;
const compact = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]/g, '');
function lev(a, b) {
  const m = a.length, n = b.length; let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[n];
}
/* Cherche le mot k dans la ligne en acceptant ~1 erreur sur 4 lettres.
   Renvoie la meilleure correspondance {start, end, d} (en lettres) ou null. */
function fuzzyMatch(line, k) {
  const L = compact(line), K = compact(k); if (K.length < 4 || L.length < K.length - 1) return null;
  // débuts et fins de mots (en lettres) : la correspondance doit commencer au début d'un mot et finir à la fin d'un mot (±1 lettre)
  const starts = new Set(), ends = new Set(); let acc = 0;
  line.split(/[^\p{L}]+/u).forEach(w => { const c = compact(w).length; if (!c) return; starts.add(acc); acc += c; ends.add(acc); });
  const near = (set, x) => set.has(x) || set.has(x - 1) || set.has(x + 1);
  const tol = Math.floor(K.length / 4); let best = null;
  for (let len = K.length - 1; len <= K.length + 1; len++)
    for (let i = 0; i + len <= L.length; i++) {
      if (!near(starts, i) || !near(ends, i + len)) continue;
      const d = lev(L.substr(i, len), K) + (len !== K.length ? 0.5 : 0);
      if (Math.floor(d) <= tol && (!best || d < best.d || (d === best.d && i < best.start))) best = { start: i, end: i + len, d };
    }
  return best;
}
const fuzzyIn = (line, k) => fuzzyMatch(line, k) ? 1 : -1;
const HEADER_JUNK = /(\btotal\s*(ht|ttc|divers)|net\s*t|\bticket\b|caiss|impression|sous\s*affili|commer[cç]ant|description|\bqt[ée]\b|montant|nontant|\btaux\b|article|divers|payer|totaux|\bprix\b|quantit|t[ée]l\b|t[ée]l\s*:|ridet|rc\s|siret|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|\d+h\d*|horaire|bienvenue|merci|www|\S@\S|\brue\b|route|bp\s?\d|bp\b|nou[mn][ée]a)/i;
function findStore(lines) {
  const top = lines.slice(0, 10), bottom = lines.length > 10 ? lines.slice(-6) : [];
  const names = SHOPS.concat(S.categories.flatMap(c => (c.keywords || '').split(',').map(k => k.trim()).filter(k => k.length >= 4 && k.toLowerCase() !== 'total')));
  // 1) une enseigne connue dans l'en-tête : on garde l'enseigne bien écrite + la suite de la ligne (ex. « Champion Robinson »)
  const known = list => { for (const l of list) {
    if (HEADER_JUNK.test(l) || (/(total|payer|montant|carte|cb\b)/i.test(l) && /\d/.test(l))) continue;
    const hit = names.map(n => ({ n, m: fuzzyMatch(l, n) })).filter(x => x.m)
      .sort((a, b) => a.m.start - b.m.start || compact(b.n).length - compact(a.n).length)[0];
    if (hit) {
      const words = l.split(/\s+/); let acc = 0; const rest = [];
      for (const w of words) { const c = compact(w).length; if (acc >= hit.m.end && c) rest.push(w); acc += c; }
      const tail = rest.filter(w => /^[\p{L}'-]{3,}$/u.test(w) && !fuzzyMatch(w, hit.n)).map(w => w[0].toUpperCase() + w.slice(1).toLowerCase());
      const brand = hit.n.toLowerCase().replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
      return { name: [brand, ...tail].join(' ').slice(0, 30), known: hit.n };
    }
  } return null; };
  const k1 = known(top); if (k1) return k1;
  // 2) sinon la ligne d'en-tête la plus « propre » (mots de 3 lettres ou plus), en retirant les débris de logo
  let best = null, bestScore = 0;
  top.forEach((l, i) => {
    if (HEADER_JUNK.test(l) || /\d{3,}/.test(l)) return;
    const words = l.split(/\s+/).filter(w => /^[\p{L}'&-]{3,}$/u.test(w));
    const score = words.reduce((s, w) => s + w.length, 0) - i; // un peu de bonus aux premières lignes
    if (words.length && score > bestScore) { bestScore = score; best = words.join(' '); }
  });
  if (best) return { name: best.replace(/\p{L}+/gu, w => w.length > 2 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w).slice(0, 30) };
  return known(bottom);
}
function parseReceipt(text, anchor) {
  const lines = text.split(/\n/).map(l => l.trim().replace(/(?<=\d)[oO](?=[\dF\s]|$)/g, '0')).filter(Boolean); const res = {};
  // Montant : on note chaque nombre candidat (lignes TOTAL / À PAYER / CB, nombres suivis de F ou XPF)
  const prio = /(t?otal|net\s*[aà]\s*payer|[aà]\s*payer|montant|esp[eè]ces|carte|bancaire|cb\b|xpf|ticket\s*r)/i, excl = /(sous[\s-]*total|tgc|tva|taxe|hors\s*taxe|rendu|monnaie|[ée]conomi|remise|fid[ée]lit|points?|article)/i;
  const score = new Map(), sure = new Set(); const add = (n, s) => score.set(n, (score.get(n) || 0) + s);
  // Bloc des taxes (TGC / TVA / Hors Taxe) : on l'écarte, mais on s'en sert pour vérifier le total (HT + TGC = TTC)
  const taxHead = /(hors\s*taxe|\bH\.?T\.?\b|\bTGC\b|\bTVA\b|taxe)/i, totalWord = /(t?otal|[aà]\s*payer|net\s)/i;
  let taxRows = 0; const taxNums = [];
  lines.forEach(l => {
    const isTax = taxHead.test(l) && !/[aà]\s*payer/i.test(l);
    const header = isTax && parseNumbers(l).filter(n => n >= 10).length === 0; // ligne de titres de colonnes
    if (isTax) taxRows = header ? 2 : 0; else if (taxRows > 0) taxRows--;
    if (isTax || (taxRows > 0 && !prio.test(l))) { taxNums.push(...parseNumbers(l.replace(/\S*\d+[.,]\d{2}(?!\d)\S*/g, ' ')).filter(n => n >= 10)); return; } // taux (22.00) ignorés
    if (excl.test(l) || /t[ée]l|ridet/i.test(l)) return;
    const clean = l.replace(/\d{1,2}\s*[\/.-]\s*\d{1,2}\s*[\/.-]\s*\d{2,4}/g, ' ');
    const isPrio = prio.test(l), isTotal = totalWord.test(l);
    parseNumbers(clean).forEach(n => { if (isPrio && n >= 10) { add(n, isTotal ? 2.5 : 1.5); if (isTotal) sure.add(n); } });
    let m; const reF = /(\d{1,3}(?:[ . ]\d{3})+|\d+)\s*(?:F\b|F(?=\s|$)|XPF|CFP)/gi;
    while ((m = reF.exec(clean))) { const n = parseInt(m[1].replace(/[ . ]/g, ''), 10); if (n >= 10 && n < 5000000) add(n, 2); }
  });
  // Contrôle : un montant égal à HT + taxe est très probablement le total TTC
  const ht = new Set(taxNums);
  for (const a of taxNums) for (const b of taxNums) if (a > b) { const s = a + b; if (score.has(s)) add(s, 4); }
  const sums = new Set(); taxNums.forEach(a => taxNums.forEach(b => { if (a > b) sums.add(a + b); }));
  ht.forEach(n => { if (score.has(n) && !sums.has(n)) add(n, -3); }); // un montant du bloc HT/TGC n'est pas le total
  // Priorité à la ligne « TOTAL À PAYER » (ou NET À PAYER, TOTAL TTC, MONTANT DÛ) quand elle est lisible
  const payLine = /([aà]\s*pa[yv][eé]|total\s*t\.?t\.?c|net\s*t\.?t\.?c|montant\s*d[uû]|net\s*[aà])/i;
  lines.forEach(l => {
    if (!payLine.test(l)) return;
    const nums = parseNumbers(l.replace(/\d+\s*articles?\S*/i, ' ')).filter(n => n >= 10);
    if (nums.length) { add(Math.max(...nums), 6); sure.add(Math.max(...nums)); }
  });
  if (!score.size) for (const a of taxNums) for (const b of taxNums) if (a > b) add(a + b, 1);
  if (score.size) {
    res.amount = [...score.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    res.amountSure = sure.has(res.amount);
  }
  // Pas de total lisible : on additionne les prix des articles (dernier prix de chaque ligne « 1x … 990 F 990 F » ou « … F/kg 681 F »)
  if (!res.amountSure) {
    let sum = 0, n = 0; const vals = [];
    lines.forEach(l => {
      if (/(total|net\s|tva|tgc|\bht\b|ttc|carte|bancaire|esp[eè]ces|rendu|ticket|articles?|lignes?)/i.test(l)) return;
      const prices = [...l.matchAll(/(\d{1,3}(?:[ .\u00a0]\d{3})+|\d+)\s*F(?![a-z])/gi)];
      if (!prices.length || prices.length >= 3 || /%\s*\d/.test(l)) return; // ligne du tableau des taxes (taux % + HT + TVA + TTC) : pas un article
      const isItem = /\b\d+\s*[xX×]\s/.test(l) || /F\s*\/\s*kg/i.test(l) || prices.length >= 2;
      if (!isItem || (!/F\s*\/\s*kg/i.test(l) && !/\p{L}{3,}/u.test(l))) return; // un article a une description (au moins un mot)
      const v = parseInt(prices[prices.length - 1][1].replace(/\D/g, ''), 10);
      if (v > 0 && v < 1000000) { sum += v; n++; vals.push(v); }
    });
    // garde-fou : si une des valeurs vaut la somme de toutes les autres, c'est une ligne de total lue comme un article
    const tot = vals.find(v => v === sum - v);
    if (tot && n >= 3) { res.amount = tot; res.fromItems = true; res.amountSure = true; }
    else if (n >= 2 && sum > (res.amount || 0)) { res.amount = sum; res.fromItems = true; }
    // Tableau des taxes : la dernière colonne (Mt.TTC) de chaque taux, additionnée, donne aussi le total
    let ttc = 0, rows = 0; const ttcCol = lines.some(l => /(tva|taux|tgc)/i.test(l) && /t\.?t\.?c\s*$/i.test(l.trim())); // tableau dont la dernière colonne est le TTC
    if (ttcCol) lines.forEach(l => { if (!/%\s*\d/.test(l)) return; const pr = [...l.matchAll(/(\d{1,3}(?:[ .\u00a0]\d{3})+|\d+)\s*F(?![a-z])/gi)]; if (pr.length >= 2) { ttc += parseInt(pr[pr.length - 1][1].replace(/\D/g, ''), 10); rows++; } });
    if (ttc > 0 && ttc === res.amount) res.amountSure = true;                 // articles et taxes concordent
    else if (ttc > 0 && !res.fromItems) { res.amount = ttc; res.fromItems = true; }
  }
  if (!score.size && !res.amount) {
    const cand = []; lines.forEach(l => { if (!/\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|t[ée]l|ridet/i.test(l)) cand.push(...parseNumbers(l)); });
    if (cand.length) res.amount = Math.max(...cand);
  }
  // qualité du montant : 3 = ligne de total, 2 = somme des articles, 1 = montant en F, 0 = au hasard
  res.amountQ = !res.amount ? -1 : res.amountSure ? 3 : res.fromItems ? 2 : score.size ? 1 : 0;
  const dt = findDate(text, anchor); if (dt) res.date = dt;
  const st = findStore(lines); if (st) { res.store = st.name; res.storeQ = st.known ? 2 : 1; }
  // Catégorie : d'abord d'après le magasin reconnu, puis d'après les mots-clés (lecture tolérante aux erreurs)
  const kw = c => (c.keywords || '').split(',').map(k => k.trim()).filter(Boolean);
  let cat = null;
  if (st) cat = fuelCat(st.known || st.name) || foodCat(st.name) || S.categories.find(c => kw(c).some(k => compact(st.name).includes(compact(k)) || (st.known && compact(st.known).includes(compact(k)))));
  if (!cat) cat = S.categories.find(c => kw(c).some(k => k.toLowerCase() !== 'total' && (k.length >= 4 ? lines.some(l => fuzzyIn(l, k) >= 0) : text.toLowerCase().includes(k.toLowerCase()))));
  if (cat) res.categoryId = cat.id;
  if (isCardSlip(lines)) Object.assign(res, parseCardSlip(lines, anchor, res));
  return res;
}
/* ---------- Ticket de carte bancaire (« ticket client ») ----------
   Modèle : CB / LE jj/mm/aa A hh:mm:ss / NOM DU COMMERÇANT / numéros… / MONTANT : / 4250 XPF / DEBIT / TICKET CLIENT */
function isCardSlip(lines) {
  const t = lines.join('\n');
  return (lines.some(l => /^\W*c\s*b\b/i.test(l) && !/\d/.test(l) && l.split(/\s+/).length <= 3) && /mont\s*a\s*n\s*t|xpf|d[ée]bit|conserver/i.test(t)) || (/ticket\s*client|a\s*conserver/i.test(t) && /mont\s*a\s*n\s*t/i.test(t) && /d[ée]bit|cr[ée]dit/i.test(t));
}
function parseCardSlip(lines, anchor, generic) {
  const out = {};
  // Montant : le nombre suivi de XPF (en bas à droite, en gras), sinon la ligne sous « MONTANT : »
  const xl = lines.filter(l => !/solde|reste|plafond|dispo/i.test(l)).map(l => ({ l, m: l.match(/(\d{1,3}(?:[ .\u00a0]\d{3})+|\d+)\s*X\s*P\s*F/i) })).filter(x => x.m);
  const xm = xl.find(x => /mont/i.test(x.l)) || xl[xl.length - 1];
  if (xm) { out.amount = parseInt(xm.m[1].replace(/\D/g, ''), 10); out.amountSure = true; out.amountQ = 3; }
  else {
    const i = lines.findIndex(l => /mont\s*a\s*n\s*t/i.test(l));
    const n = i >= 0 ? parseNumbers(lines.slice(i, i + 2).join(' ')).filter(x => x >= 10) : [];
    out.amount = n.length ? n[0] : undefined; out.amountQ = n.length ? 2 : -1; // pas de montant lisible : on laisse vide plutôt que de prendre un numéro de carte
  }
  // Date : la ligne qui commence par « LE » (juste après la ligne « CB »), suivie de « A hh:mm:ss »
  let li = lines.findIndex(l => /^\W*[LH1I|][E3]\s/i.test(l) && /\d/.test(l));
  if (li < 0) li = lines.findIndex(l => /\d\S{0,3}[\/#%]\S{1,6}\s+[AÀ]\s+\d{1,2}/.test(l));
  if (li >= 0) {
    const part = lines[li].replace(/^\W*\S{1,2}\s+(?=\S*\d)/, '').replace(/^\D{1,2}(?=\d)/, '').split(/\s+[AÀà]\s+|\s+\d{1,2}:\d{2}/)[0];
    const d = findDate(part, anchor);
    out.date = d || null; // illisible : l'app mettra le jour de la photo
    // Commerçant : la ligne juste après la ligne de date
    let words = (lines[li + 1] || '').split(/\s+/).filter(w => /^[\p{L}'&.-]+$/u.test(w));
    while (words.length && words[0].length <= 2 && !/^dr\.?$/i.test(words[0])) words.shift();   // débris en début de ligne
    while (words.length && words[words.length - 1].replace(/\./g, '').length <= 2) words.pop(); // débris en fin de ligne
    const name = words.join(' ');
    if (name && /\p{L}{3,}/u.test(name)) {
      const known = SHOPS.concat(S.categories.flatMap(c => (c.keywords || '').split(',').map(k => k.trim()).filter(k => k.length >= 4))).find(n => fuzzyMatch(name, n));
      const tc = s => s.toLowerCase().replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
      let full = tc(name);
      if (known) { const m = fuzzyMatch(name, known); let acc = 0; const rest = []; name.split(/\s+/).forEach(w => { const c = compact(w).length; if (acc >= m.end && c) rest.push(w); acc += c; }); full = [tc(known), ...rest.map(tc)].join(' '); } // enseigne bien écrite + le reste (ex. « Auchan Auteuil »)
      out.store = full.slice(0, 30); out.storeQ = 2;
    } else out.store = null;
  }
  if (out.date === null) delete out.date;
  if (out.store === null) { delete out.store; if (generic.store && /^(nfc|proxi|cb)/i.test(generic.store)) out.store = undefined; }
  // Catégorie d'après le commerçant (docteur / pharmacie → Santé, sinon mots-clés)
  if (out.store) {
    const kw = c => (c.keywords || '').split(',').map(k => k.trim()).filter(k => k.length >= 4);
    let cat = /^(dr|docteur|pharmacie|cabinet|laboratoire|kin[ée])\b/i.test(out.store) ? S.categories.find(c => /sant[ée]/i.test(c.name)) : (fuelCat(out.store) || foodCat(out.store));
    cat = cat || S.categories.find(c => kw(c).some(k => fuzzyMatch(out.store, k)));
    out.categoryId = cat ? cat.id : undefined;
  } else out.categoryId = undefined;
  return out;
}
const photoUrls = new Map();
async function photoUrl(id) {
  if (photoUrls.has(id)) return photoUrls.get(id);
  const p = await dbGet('photos', id); if (!p) return '';
  const u = URL.createObjectURL(p.blob); photoUrls.set(id, u); return u;
}
function loadThumbs() { document.querySelectorAll('img[data-photo]').forEach(async i => { i.src = await photoUrl(i.dataset.photo); }); }

/* ---------- Saisie d'une dépense ---------- */
let draft = null;
function expenseSheet(id, catId) {
  const e = id ? S.expenses.find(x => x.id === id) : null;
  draft = e ? { ...e, newBlob: null } : { id: null, date: today(), amount: '', categoryId: catId || (S.categories[0] || {}).id, note: '', photoId: null, newBlob: null };
  if (!e) draft.spread = !!catOf(draft.categoryId).spread;
  const chips = S.categories.map(c => `<button type="button" class="chip ${c.id === draft.categoryId ? 'on' : ''}" data-cat="${c.id}">${c.icon} ${esc(c.name)}</button>`).join('');
  sheet(`<h3>${e ? 'Modifier la dépense' : 'Nouvelle dépense'}</h3>
    <div class="photo-zone">
      <label class="btn">📷 Photo du ticket<input type="file" accept="image/*" capture="environment" hidden id="ph-cam"></label>
      <label class="btn ghost">🖼️ Galerie<input type="file" accept="image/*" hidden id="ph-gal"></label>
    </div>
    <img id="ph-prev" class="preview ${draft.photoId ? '' : 'hidden'}" alt="Photo du ticket">
    <div id="ocr" class="ocr hidden"></div>
    <form id="ef">
      <label class="f"><span>Montant (F CFP)</span><input class="amount" name="amount" inputmode="numeric" placeholder="0" value="${draft.amount}"></label>
      <label class="f"><span>Date</span><input type="date" name="date" value="${draft.date}"></label>
      <label class="f"><span>Catégorie</span></label><div class="chips" id="chips">${chips}</div>
      <label class="f"><span>Description (magasin, détail…)</span><input name="note" value="${esc(draft.note)}" placeholder="ex. Casino Johnston"></label>
      <label class="chk"><input type="checkbox" name="spread" ${draft.spread ? 'checked' : ''}> Étaler sur la fin du mois budgétaire (entretien, grosse dépense)</label>
      <p class="help">Cochée : la dépense est retirée du budget de sa date jusqu’à la fin du mois budgétaire, au lieu de peser seulement sur sa semaine.</p>
      <div class="btns"><button type="submit" class="btn">Enregistrer</button><button type="button" class="btn ghost" onclick="closeSheet()">Annuler</button></div>
      ${e ? `<div class="btns">${e.photoId ? `<button type="button" class="btn ghost" id="ph-rm">Retirer la photo</button>` : ''}<button type="button" class="btn danger" id="ex-del">Supprimer</button></div>` : ''}
    </form>`);
  if (draft.photoId) photoUrl(draft.photoId).then(u => $('#ph-prev').src = u);
  $('#ph-prev').onclick = () => { if ($('#ph-prev').src) window.open($('#ph-prev').src, '_blank'); };
  $('#chips').onclick = ev => { const b = ev.target.closest('.chip'); if (!b) return; draft.categoryId = b.dataset.cat; document.querySelectorAll('#chips .chip').forEach(c => c.classList.toggle('on', c === b)); syncSpreadBox(); };
  ['#ph-cam', '#ph-gal'].forEach(s => $(s).onchange = ev => ev.target.files[0] && handlePhoto(ev.target.files[0]));
  const f = $('#ef');
  f.onsubmit = async ev => {
    ev.preventDefault();
    const amount = toInt(f.amount.value); if (amount <= 0) { toast('Indique un montant'); return; }
    const exp = { id: draft.id || uid(), date: f.date.value || today(), amount, categoryId: draft.categoryId, note: f.note.value.trim(), photoId: draft.photoId, created: draft.created || Date.now(), spread: f.spread.checked };
    if (draft.ocrStore && exp.note) learnAlias(draft.ocrStore, exp.note, exp.categoryId);
    if (draft.newBlob) {
      if (draft.oldPhotoId) await dbDel('photos', draft.oldPhotoId);
      exp.photoId = uid(); await dbPut('photos', { id: exp.photoId, blob: draft.newBlob, driveId: null });
    } else if (draft.removePhoto && draft.oldPhotoId) await dbDel('photos', draft.oldPhotoId);
    put('expenses', exp); closeSheet();
    ui.week = mondayOf(exp.date); ui.tab = 'week'; render();
    toast(`Dépense de ${fmt(amount)} enregistrée`);
  };
  if (e) {
    $('#ex-del').onclick = async () => { if (!confirm('Supprimer cette dépense ?')) return; if (e.photoId) await dbDel('photos', e.photoId); remove('expenses', e.id); closeSheet(); render(); toast('Dépense supprimée'); };
    if ($('#ph-rm')) $('#ph-rm').onclick = () => { draft.oldPhotoId = draft.photoId; draft.photoId = null; draft.removePhoto = true; $('#ph-prev').classList.add('hidden'); $('#ph-rm').remove(); };
  }
}
/* Catégorie choisie : la case « étaler » suit le réglage de la catégorie (nouvelle dépense seulement) */
function syncSpreadBox() { const f = $('#ef'); if (!f || draft.id) return; f.spread.checked = !!catOf(draft.categoryId).spread; }
async function handlePhoto(file) {
  const o = $('#ocr'); o.classList.remove('hidden'); o.textContent = 'Compression de la photo…';
  try {
    const img = await loadImg(file); const blob = await compress(img);
    if (draft.photoId && !draft.oldPhotoId) draft.oldPhotoId = draft.photoId;
    draft.newBlob = blob; draft.photoId = 'pending';
    const p = $('#ph-prev'); p.src = URL.createObjectURL(blob); p.classList.remove('hidden');
    o.textContent = `Photo optimisée : ${Math.round(file.size / 1024)} Ko → ${Math.round(blob.size / 1024)} Ko. Lecture du ticket…`;
    const kb = Math.round(blob.size / 1024);
    const lm = file.lastModified ? new Date(file.lastModified) : new Date();
    const shot = lm.getFullYear() + '-' + pad(lm.getMonth() + 1) + '-' + pad(lm.getDate()); // jour de la photo
    const { r, text } = await ocrReceipt(img, shot, (ps, pc) => { if ($('#ocr')) $('#ocr').textContent = `Photo : ${kb} Ko. Lecture du ticket${ps > 1 ? ' (' + ps + 'e passage)' : ''}… ${pc} %`; });
    const f = $('#ef'); if (!f) return;
    draft.ocrStore = r.rawStore || r.store || null;
    const found = [];
    if (r.amount) { f.amount.value = r.amount; found.push('montant ' + fmt(r.amount) + (r.fromItems && !r.amountSure ? ' (total illisible : somme des articles)' : '')); }
    if (r.date) { f.date.value = r.date; found.push('date ' + fshort(r.date)); }
    const noDate = !r.date;
    if (noDate && shot <= today()) f.date.value = shot;
    if (r.store && !f.note.value) { f.note.value = r.store; found.push('« ' + r.store + ' »'); }
    if (r.categoryId) { draft.categoryId = r.categoryId; document.querySelectorAll('#chips .chip').forEach(c => c.classList.toggle('on', c.dataset.cat === r.categoryId)); syncSpreadBox(); found.push(catOf(r.categoryId).name); }
    $('#ocr').innerHTML = (found.length ? `✅ Trouvé : ${esc(found.join(', '))}.${noDate ? '<br>📅 Date illisible sur le ticket : j’ai mis le jour de la photo (${fshort(f.date.value)}), corrige si besoin.' : ''}<br><b>Vérifie avant d’enregistrer.</b>` : '⚠️ Je n’ai pas réussi à lire le ticket. Saisis le montant à la main (la photo sera bien conservée).')
      + `<details style="margin-top:6px"><summary>Voir le texte lu</summary><pre style="white-space:pre-wrap;font-size:12px;margin:6px 0 0">${esc(text)}</pre></details>`;
  } catch (err) {
    console.error(err);
    if ($('#ocr')) $('#ocr').textContent = draft.newBlob ? '⚠️ Lecture automatique indisponible pour le moment (le moteur de lecture se met en place au premier scan avec internet). Saisis le montant à la main, la photo est conservée.' : '⚠️ Impossible de lire cette image.';
  }
}

/* ---------- Google Drive ---------- */
let gToken = null, gExp = 0;
const clientId = () => (S.settings.clientId || (window.BUDGET_CONFIG || {}).googleClientId || '').trim();
async function token() {
  if (!clientId()) throw new Error('Renseigne d’abord l’identifiant client Google dans Réglages (voir le guide).');
  if (gToken && Date.now() < gExp) return gToken;
  if (!window.google || !google.accounts) await loadScript('https://accounts.google.com/gsi/client');
  return new Promise((res, rej) => {
    const c = google.accounts.oauth2.initTokenClient({
      client_id: clientId(), scope: 'https://www.googleapis.com/auth/drive.file',
      callback: r => { if (r.error) return rej(new Error(r.error)); gToken = r.access_token; gExp = Date.now() + (r.expires_in - 60) * 1000; res(gToken); },
      error_callback: e => rej(new Error(e.message || e.type || 'Connexion Google annulée'))
    });
    c.requestAccessToken();
  });
}
async function gf(url, opt = {}) {
  const t = await token(); opt.headers = Object.assign({}, opt.headers, { Authorization: 'Bearer ' + t });
  const r = await fetch(url, opt); if (!r.ok) throw new Error('Google Drive : erreur ' + r.status + ' ' + (await r.text()).slice(0, 150)); return r;
}
const DAPI = 'https://www.googleapis.com/drive/v3/files', UAPI = 'https://www.googleapis.com/upload/drive/v3/files';
async function gFind(q) { const r = await gf(`${DAPI}?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc`); return (await r.json()).files[0]; }
async function gFolder() {
  let f = await gFind(`name='${DRIVE_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  if (!f) f = await (await gf(`${DAPI}?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: DRIVE_FOLDER, mimeType: 'application/vnd.google-apps.folder' }) })).json();
  return f.id;
}
/* Sous-dossier « Tickets » du dossier Budget Hebdo : toutes les photos y sont rangées */
const DRIVE_TICKETS = 'Tickets';
const DRIVE_EXPORTS = 'Exports';
async function gSubFolder(parent, name) {
  let f = await gFind(`name='${name}' and '${parent}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  if (!f) f = await (await gf(`${DAPI}?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }) })).json();
  return f.id;
}
async function gTicketsFolder(parent) {
  let f = await gFind(`name='${DRIVE_TICKETS}' and '${parent}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  if (!f) f = await (await gf(`${DAPI}?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: DRIVE_TICKETS, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }) })).json();
  return f.id;
}
async function gUpload(meta, blob, fileId) {
  const fd = new FormData(); fd.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' })); fd.append('file', blob);
  const r = await gf(fileId ? `${UAPI}/${fileId}?uploadType=multipart&fields=id` : `${UAPI}?uploadType=multipart&fields=id`, { method: fileId ? 'PATCH' : 'POST', body: fd });
  return (await r.json()).id;
}
async function gMeta(id) { return (await gf(`${DAPI}/${id}?fields=id,modifiedTime`)).json(); }
/* ---------- Synchronisation automatique avec Google Drive ----------
   Le fichier budget-data.json du Drive est la copie de référence : il est réécrit tout seul après chaque modification
   (quand la connexion Google est active), et rechargé si le Drive contient une version plus récente. */
let driveBusy = false, driveTimer = null, driveQuiet = false, driveConflict = null;
const tokenOk = () => !!gToken && Date.now() < gExp;
const isDirty = () => { try { return localStorage.getItem('bh-dirty') === '1'; } catch { return false; } };
const setDirty = v => { try { v ? localStorage.setItem('bh-dirty', '1') : localStorage.removeItem('bh-dirty'); } catch {} };
function markDirty() { if (driveQuiet || !S.settings || !S.settings.driveAuto) return; setDirty(true); clearTimeout(driveTimer); driveTimer = setTimeout(() => driveSync(), 4000); }
/* Envoi des données sur Drive. Renvoie 'ok', ou 'conflict' si le fichier du Drive a changé ailleurs (sauf force). */
async function driveBackup(say, force) {
  const folder = await gFolder();
  const existing = await gFind(`name='${DRIVE_DATA}' and '${folder}' in parents and trashed=false`);
  const known = S.settings.driveModified;
  if (existing && !force && (!known || existing.modifiedTime !== known)) { driveConflict = existing; return 'conflict'; }
  const photos = await dbAll('photos'); const todo = photos.filter(p => !p.driveId); let n = 0;
  if (photos.length) {
    const tdir = await gTicketsFolder(folder);
    for (const p of todo) { n++; say(`Envoi des photos… ${n}/${todo.length}`); p.driveId = await gUpload({ name: `ticket-${p.id}.jpg`, parents: [tdir] }, p.blob); p.inTickets = true; await dbPut('photos', p); }
    // photos déjà envoyées à la racine du dossier (anciennes versions) : on les déplace dans « Tickets »
    for (const p of photos.filter(x => x.driveId && !x.inTickets)) {
      try { await gf(`${DAPI}/${p.driveId}?addParents=${tdir}&removeParents=${folder}&fields=id`, { method: 'PATCH' }); } catch (e) { console.warn('déplacement photo', p.id, e); }
      p.inTickets = true; await dbPut('photos', p);
    }
  }
  say('Envoi des données…');
  const blob = new Blob([JSON.stringify(await snapshot(false))], { type: 'application/json' });
  const id = await gUpload(existing ? { name: DRIVE_DATA } : { name: DRIVE_DATA, parents: [folder] }, blob, existing && existing.id);
  const monthly = `budget-data-${curYm()}.json`; const m = await gFind(`name='${monthly}' and '${folder}' in parents and trashed=false`);
  await gUpload(m ? { name: monthly } : { name: monthly, parents: [folder] }, blob, m && m.id);
  const meta = await gMeta(id);
  driveQuiet = true; S.settings.lastBackup = Date.now(); S.settings.driveModified = meta.modifiedTime; saveSettings(); driveQuiet = false;
  setDirty(false); driveConflict = null; return 'ok';
}
async function driveRestore(say) {
  const folder = await gFolder(); const f = await gFind(`name='${DRIVE_DATA}' and '${folder}' in parents and trashed=false`);
  if (!f) throw new Error('Aucune sauvegarde trouvée sur le Drive');
  const data = await (await gf(`${DAPI}/${f.id}?alt=media`)).json();
  const auto = S.settings.driveAuto;
  driveQuiet = true;
  try { await importData(data, async p => p.driveId ? await (await gf(`${DAPI}/${p.driveId}?alt=media`)).blob() : null); S.settings.driveAuto = auto; S.settings.driveModified = f.modifiedTime; S.settings.lastBackup = Date.now(); saveSettings(); }
  finally { driveQuiet = false; }
  setDirty(false); driveConflict = null; applyTheme(); ui.month = curYm();
}
/* Synchronisation silencieuse : seulement si la connexion Google est encore valide, sinon un bandeau invite à toucher */
async function driveSync() {
  if (!S.settings.driveAuto || driveBusy || !isDirty()) return;
  if (!tokenOk() || !navigator.onLine) { refreshSyncBanner(); return; }
  driveBusy = true;
  try { await driveBackup(() => {}, false); } catch (e) { console.warn('sync Drive', e); }
  finally { driveBusy = false; refreshSyncBanner(); }
}
function syncBanner() {
  if (!S.settings.driveAuto) return '';
  if (driveConflict) return `<div class="banner" id="sync-banner">☁️ Le fichier sur Google Drive est différent de celui de ce téléphone (modifié le ${new Date(driveConflict.modifiedTime).toLocaleString('fr-FR')}).<div class="btns"><button class="btn" onclick="A.syncLoad()">Charger la version Drive</button><button class="btn ghost" onclick="A.syncForce()">Garder ce téléphone</button></div></div>`;
  if (!clientId()) return `<div class="banner" id="sync-banner">☁️ Synchronisation Drive activée, mais l’identifiant Google manque (Réglages).</div>`;
  if (isDirty() && !tokenOk()) return `<div class="banner" id="sync-banner">☁️ Des modifications ne sont pas encore sur Google Drive.<br><button class="btn" onclick="A.syncNow()">Synchroniser</button></div>`;
  if (!tokenOk() && !S.settings.driveModified) return `<div class="banner" id="sync-banner">☁️ Connecte Google Drive pour démarrer la synchronisation.<br><button class="btn" onclick="A.syncNow()">Connecter</button></div>`;
  return '<span id="sync-banner"></span>';
}
function refreshSyncBanner() { const el = $('#sync-banner'); if (el) el.outerHTML = syncBanner(); const s = $('#sync-state'); if (s) s.textContent = syncStateText(); }
function syncStateText() {
  if (!S.settings.driveAuto) return 'Synchronisation automatique désactivée.';
  if (driveConflict) return '⚠️ Version différente sur le Drive : choix à faire sur l’accueil.';
  if (isDirty()) return tokenOk() ? '⏳ Envoi en cours…' : '⏳ Modifications en attente : touche « Sauvegarder » ou le bandeau de l’accueil.';
  return '✅ Drive à jour' + (S.settings.lastBackup ? ' (' + new Date(S.settings.lastBackup).toLocaleString('fr-FR') + ')' : '') + '.';
}
function dstat(t) { const e = $('#drive-status'); if (e) e.textContent = t; toast(t); }
async function snapshot(withPhotoData) {
  const photos = await dbAll('photos'); const data = { app: 'budget-hebdo', version: 1, exportedAt: new Date().toISOString() };
  data.settings = { ...S.settings }; LIST_STORES.forEach(s => data[s] = S[s]);
  data.photos = withPhotoData ? await Promise.all(photos.map(async p => ({ id: p.id, driveId: p.driveId, data: await blobToDataUrl(p.blob) }))) : photos.map(p => ({ id: p.id, driveId: p.driveId, inTickets: !!p.inTickets }));
  return data;
}
const blobToDataUrl = b => new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); });
async function importData(data, getPhoto) {
  if (!data || data.app !== 'budget-hebdo') throw new Error('Fichier non reconnu');
  for (const s of STORES) await dbClear(s);
  if (dirHandle) await dbPut('settings', { id: 'dir', handle: dirHandle });
  const keep = { clientId: S.settings.clientId };
  S.settings = Object.assign({ months: {} }, data.settings, keep.clientId ? keep : {}); await dbPut('settings', S.settings);
  for (const s of LIST_STORES) { S[s] = data[s] || []; for (const o of S[s]) await dbPut(s, o); }
  photoUrls.clear(); let n = 0;
  for (const p of data.photos || []) {
    try { const blob = await getPhoto(p); if (blob) await dbPut('photos', { id: p.id, blob, driveId: p.driveId || null, inTickets: !!p.inTickets }); } catch (e) { console.warn('photo', p.id, e); }
    n++; dstat(`Restauration des photos… ${n}/${data.photos.length}`);
  }
  invalidate();
}

/* ---------- Fichier de données dans un dossier du téléphone ----------
   L'utilisateur choisit un dossier une fois ; l'application y écrit budget.json (toutes les données)
   et un sous-dossier tickets/ (les photos) après chaque modification. Le stockage du navigateur ne sert plus que de copie de travail. */
const FILE_NAME = 'budget.json', FILE_PHOTOS = 'tickets';
const fileSupported = () => typeof window.showDirectoryPicker === 'function';
let dirHandle = null, fileState = 'off', fileTimer = null, fileBusy = false, fileLast = null, fileErr = '';
/* Journal des étapes (affiché dans Réglages) pour comprendre un échec sur le téléphone */
const fileLog = [];
function flog(msg) { fileLog.push(new Date().toLocaleTimeString('fr-FR') + ' — ' + msg); if (fileLog.length > 30) fileLog.shift(); const el = $('#file-log'); if (el) el.textContent = fileLog.join('\n'); }
const errTxt = e => (e && (e.name ? e.name + ' : ' : '') + (e.message || String(e))) || 'erreur inconnue';
/* Écrit un fichier ; si le remplacement échoue (certains dossiers Android), on supprime puis on recrée */
async function writeFile(dir, name, content) {
  try { const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(content); await w.close(); }
  catch (e) { flog('écriture directe de ' + name + ' refusée (' + errTxt(e) + '), 2e essai'); try { await dir.removeEntry(name); } catch {} const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(content); await w.close(); }
}
async function writeDataTo(dir) {
  const photos = await dbAll('photos');
  if (photos.length) {
    const pdir = await dir.getDirectoryHandle(FILE_PHOTOS, { create: true });
    const have = new Set(); for await (const name of pdir.keys()) have.add(name);
    for (const p of photos) { const n = `ticket-${p.id}.jpg`; if (have.has(n)) continue; await writeFile(pdir, n, p.blob); }
  }
  const data = await snapshot(false); data.savedAt = new Date().toISOString();
  // createWritable écrit dans un fichier temporaire et ne remplace budget.json qu'à la fermeture : l'ancien reste intact en cas d'échec
  await writeFile(dir, FILE_NAME, JSON.stringify(data, null, 1));
  return data.savedAt;
}
async function readDataFrom(dir) {
  const f = await (await dir.getFileHandle(FILE_NAME)).getFile(); const data = JSON.parse(await f.text());
  let pdir = null; try { pdir = await dir.getDirectoryHandle(FILE_PHOTOS); } catch {}
  return { data, getPhoto: async p => { if (!pdir) return null; try { const f = await (await pdir.getFileHandle(`ticket-${p.id}.jpg`)).getFile(); return new Blob([await f.arrayBuffer()], { type: 'image/jpeg' }); } catch { return null; } } }; // copie en mémoire : indépendante du fichier
}
async function filePermission(ask) {
  if (!dirHandle) return false;
  const o = { mode: 'readwrite' };
  if (!dirHandle.queryPermission) return true; // dossier interne (tests)
  if (await dirHandle.queryPermission(o) === 'granted') return true;
  return ask ? (await dirHandle.requestPermission(o)) === 'granted' : false;
}
function scheduleFileSync() { if (!dirHandle || fileState === 'off') return; clearTimeout(fileTimer); fileTimer = setTimeout(fileSync, 1200); }
async function fileSync() {
  if (!dirHandle || fileBusy) return; fileBusy = true;
  try {
    if (!(await filePermission(false))) { fileState = 'locked'; flog('autorisation absente : enregistrement en attente'); return; }
    fileLast = await writeDataTo(dirHandle); fileState = 'ok'; fileErr = ''; flog('budget.json enregistré');
  } catch (e) { console.error(e); fileState = 'error'; fileErr = errTxt(e); flog('ÉCHEC : ' + fileErr); }
  finally { fileBusy = false; const el = $('#file-status'); if (el) el.innerHTML = fileStatusText(); }
}
function fileStatusText() {
  if (!fileSupported() && !dirHandle) return '❌ Cette fonction n’est pas disponible dans ce navigateur. Garde la sauvegarde Google Drive.';
  if (!dirHandle) return 'Aucun dossier choisi : les données restent seulement dans le navigateur.';
  if (fileState === 'locked') return `🔒 Dossier « ${esc(dirHandle.name)} » choisi, mais Chrome n’a pas encore autorisé l’écriture. Touche « Autoriser l’écriture ».`;
  if (fileState === 'error') return `⚠️ Dossier « ${esc(dirHandle.name)} » : écriture impossible (${esc(fileErr)}).`;
  return `✅ Dossier « ${esc(dirHandle.name)} » : fichier ${FILE_NAME} ${fileLast ? 'enregistré le ' + new Date(fileLast).toLocaleString('fr-FR') : 'en attente du premier enregistrement'}.`;
}
async function fileInit() {
  try { const rec = await dbGet('settings', 'dir'); if (rec && rec.handle) { dirHandle = rec.handle; fileState = (await filePermission(false)) ? 'ok' : 'locked'; flog('dossier « ' + dirHandle.name + ' » retrouvé au lancement, autorisation ' + (fileState === 'ok' ? 'active' : 'à redonner')); } else flog('aucun dossier mémorisé au lancement'); } catch (e) { console.warn(e); flog('lecture du dossier mémorisé impossible : ' + errTxt(e)); }
}

/* ---------- Installation PWA ---------- */
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; if (ui.tab === 'settings') render(); });

/* ---------- Actions ---------- */
const SAV = {
  fixed: { ico: '🐷', hue: 150, label: 'Épargne programmée', sub: () => 'réparti sur tout le mois' },
  extra: { ico: '⭐', hue: 50, label: 'Épargne exceptionnelle', sub: i => 'retiré du ' + fshort(i.date) + ' au ' + fshort(cycleEnd(i.month)) },
  back: { ico: '↩️', hue: 200, label: 'Retour d’épargne', sub: i => 'ajouté du ' + fshort(i.date) + ' au ' + fshort(cycleEnd(i.month)) }
};
const A = {
  week(n) { ui.week = addDays(ui.week, 7 * n); render(); },
  thisWeek() { ui.week = mondayOf(today()); render(); },
  openWeek(m) { ui.week = m; go('week'); },
  month(n) { ui.month = addMonths(ui.month, n); render(); },
  expense(id, catId) { expenseSheet(id, catId); },
  addIncome(ym, typeId) {
    const types = S.incomeTypes.filter(t => t.active); if (!types.length) { toast('Ajoute d’abord un type de revenu dans Réglages'); return; }
    const t0 = types.find(t => t.id === typeId) || types[0];
    const d = ym === curYm() ? today() : pStart(incKeyFor(t0, ym), incDay(t0));
    form('Revenu reçu — ' + fmonth(ym), [
      { k: 'typeId', l: 'Type de revenu', t: 'select', o: types.map(t => ({ v: t.id, l: t.name })) },
      { k: 'amount', l: 'Montant reçu (F CFP)', t: 'money' },
      { k: 'date', l: 'Date de prise en compte', t: 'date', help: 'Le montant est réparti à partir de cette date jusqu’à la fin de la période de ce revenu (réglée dans Réglages). Tu peux mettre la date de facturation si le montant est déjà connu, même si le virement arrive plus tard.' }],
      { typeId: t0.id, amount: t0.variable ? (t0.amount || '') : t0.amount, date: t0.variable ? d : pStart(incKeyFor(t0, ym), incDay(t0)) },
      v => { if (v.amount <= 0) { toast('Indique un montant'); return false; } const t = S.incomeTypes.find(x => x.id === v.typeId); const dt = v.date || today(); put('monthItems', { id: uid(), month: isSliding(t) ? dt.slice(0, 7) : pOf(dt, incDay(t)), kind: 'income', typeId: v.typeId, name: t.name, amount: v.amount, date: dt, auto: false }); toast('Revenu ajouté, semaines recalculées'); });
  },
  savingSet() { A.savLine(savLines()[0] && savLines()[0].id); },
  savLine(id) {
    const l = id ? savLines().find(x => x.id === id) : { id: uid(), name: '', amount: '', day: 1, active: true };
    form(id ? 'Virement mensuel — ' + l.name : 'Nouveau virement mensuel', [
      { k: 'name', l: 'Nom', ph: 'ex. Épargne, Investissement' },
      { k: 'amount', l: 'Montant mensuel (F CFP)', t: 'money' },
      { k: 'active', l: 'Actif', t: 'chk', help: 'Un mois sans virement ou avec un autre montant : modifie ou supprime la ligne dans l’onglet Mois.' }],
      l,
      v => { if (!v.name) { toast('Nom requis'); return false; } const n = { ...l, name: v.name, amount: v.amount, active: v.active }; const list = savLines(); const i = list.findIndex(x => x.id === n.id); if (i >= 0) list[i] = n; else list.push(n); syncSavings(n.id); toast('Virement mensuel enregistré'); },
      id ? () => { S.settings.savLines = savLines().filter(x => x.id !== id); syncSavings(id, true); } : null);
  },
  savingMenu(ym) {
    sheet(`<h3>Épargne</h3><div class="choice">
      <button class="choice-btn" onclick="A.addSaving('back','${ym || ''}')"><span>↩️</span><b>Un retour d’épargne</b><small>virement de l’épargne vers le compte courant</small></button>
      <button class="choice-btn" onclick="A.addSaving('extra','${ym || ''}')"><span>⭐</span><b>Une épargne exceptionnelle</b><small>prime ou somme mise de côté en plus</small></button></div>`);
  },
  addSaving(sav, ym) {
    const d = !ym || ym === curYm() ? today() : cycleStart(ym), k = SAV[sav];
    form(k.label, [
      { k: 'amount', l: 'Montant (F CFP)', t: 'money' },
      { k: 'date', l: 'Date du virement', t: 'date', help: sav === 'back' ? 'Le montant s’ajoute à ton budget de cette date jusqu’à la fin du mois budgétaire (la veille du salaire suivant).' : 'Le montant est retiré de ton budget de cette date jusqu’à la fin du mois budgétaire.' },
      { k: 'name', l: 'Libellé', ph: sav === 'back' ? 'Retour d’épargne' : 'ex. Prime de décembre' }],
      { date: d },
      v => { if (v.amount <= 0) { toast('Indique un montant'); return false; } const dt = v.date || today(); put('monthItems', { id: uid(), month: cycleOf(dt), kind: 'saving', sav, name: v.name || k.label, amount: v.amount, date: dt, auto: false }); toast(sav === 'back' ? 'Retour d’épargne ajouté, semaines recalculées' : 'Épargne ajoutée, semaines recalculées'); });
  },
  chargeMenu(ym) {
    sheet(`<h3>Charges</h3><div class="choice">
      ${S.chargeTypes.some(t => t.active && t.variable) ? `<button class="choice-btn" onclick="A.addBill('${ym}')"><span>🧾</span><b>Une facture</b><small>électricité, téléphone… avec sa date de prélèvement</small></button>` : ''}
      <button class="choice-btn" onclick="A.addPlan('${ym}')"><span>📆</span><b>Un échéancier</b><small>grosse facture payée en plusieurs mois</small></button>
      <button class="choice-btn" onclick="A.addCharge('${ym}')"><span>📄</span><b>Une charge ponctuelle</b><small>dépense exceptionnelle sur ce mois</small></button></div>`);
  },
  addBill(ym, typeId) {
    const types = S.chargeTypes.filter(t => t.active && t.variable); if (!types.length) { toast('Coche « Montant variable » sur une charge dans Réglages'); return; }
    const t0 = types.find(t => t.id === typeId) || types.find(t => billsPending(ym || curYm()).includes(t)) || types[0];
    form('Facture', [
      { k: 'typeId', l: 'Charge', t: 'select', o: types.map(t => ({ v: t.id, l: t.name })) },
      { k: 'amount', l: 'Montant de la facture (F CFP)', t: 'money' },
      { k: 'date', l: 'Date du prélèvement', t: 'date', help: 'La facture compte dans le mois budgétaire de son prélèvement (ex. prélevée le 5 décembre → budget de décembre, du 25 nov. au 24 déc.) et remplace l’estimation de ce mois.' }],
      { typeId: t0.id, date: ym && ym !== curYm() ? cycleStart(ym) : today() },
      v => { if (v.amount <= 0) { toast('Indique un montant'); return false; } const t = S.chargeTypes.find(x => x.id === v.typeId); const dt = v.date || today(); const K = cycleOf(dt);
        if (K < startYm()) { toast('Prélèvement avant le début du suivi : non compté'); }
        put('monthItems', { id: uid(), month: K, kind: 'charge', bill: true, typeId: t.id, name: t.name, amount: v.amount, date: dt, auto: false }); toast('Facture enregistrée : budget de ' + fdate(K + '-01', { month: 'long' }) + ' recalculé'); });
  },
  /* Échéancier : une charge exceptionnelle payée en N prélèvements mensuels ; chaque échéance compte dans le mois budgétaire de son prélèvement */
  addPlan(ym) {
    form('Échéancier', [
      { k: 'name', l: 'Libellé', ph: 'ex. Facture d’eau (fuite)' },
      { k: 'total', l: 'Montant total à payer (F CFP)', t: 'money' },
      { k: 'n', l: 'Nombre de mensualités', t: 'select', o: Array.from({ length: 35 }, (_, i) => ({ v: String(i + 2), l: (i + 2) + ' mois' })) },
      { k: 'date', l: 'Date du premier prélèvement', t: 'date', help: 'Les échéances suivantes sont prélevées le même jour les mois suivants. Le total est partagé en parts égales ; si ton échéancier prévoit des montants différents, touche ensuite l’échéance concernée dans l’onglet Mois pour la corriger.' }],
      { n: '3', date: ym && ym !== curYm() ? cycleStart(ym) : today() },
      v => {
        const n = +v.n, d = v.date || today();
        if (!v.name || v.total <= 0) { toast('Libellé et montant requis'); return false; }
        const base = Math.floor(v.total / n), first = v.total - base * (n - 1), plan = uid();
        for (let k = 0; k < n; k++) { const dt = addMonthDate(d, k); put('monthItems', { id: uid(), month: cycleOf(dt), kind: 'charge', bill: true, plan, planN: k + 1, planOf: n, typeId: null, name: `${v.name} (${k + 1}/${n})`, amount: k ? base : first, date: dt, auto: false }); }
        toast(`Échéancier créé : ${n} prélèvements, du ${fshort(d)} au ${fshort(addMonthDate(d, n - 1))}`);
      });
  },
  addCharge(ym) {
    form('Charge — ' + fmonth(ym), [{ k: 'name', l: 'Libellé', ph: 'ex. Réparation voiture' }, { k: 'amount', l: 'Montant (F CFP)', t: 'money' },
      { k: 'date', l: 'Date du prélèvement', t: 'date', help: 'Comptée sur tout ce mois budgétaire ; la date sert au solde du compte et au rapprochement bancaire.' }], { date: ym === curYm() ? today() : cycleStart(ym) },
      v => { if (!v.name || v.amount <= 0) { toast('Libellé et montant requis'); return false; } const dt = v.date && inCycle(v.date, ym) ? v.date : cycleStart(ym); put('monthItems', { id: uid(), month: ym, kind: 'charge', typeId: null, name: v.name, amount: v.amount, date: dt, dday: true, auto: false }); });
  },
  editItem(id) {
    const it = S.monthItems.find(i => i.id === id);
    const fields = [{ k: 'amount', l: 'Montant (F CFP)', t: 'money' }];
    if (it.kind === 'income') fields.push({ k: 'date', l: 'Date de prise en compte', t: 'date', help: 'Réparti à partir de cette date jusqu’à la fin de la période de ce revenu.' });
    if (it.kind === 'charge') fields.push({ k: 'date', l: 'Date du prélèvement', t: 'date', help: it.bill ? 'La facture compte dans le mois budgétaire de son prélèvement.' : 'Pour ce mois seulement. La charge reste répartie sur tout le mois budgétaire ; la date sert au solde du compte et au rapprochement bancaire.' });
    if (it.kind === 'saving') fields.push({ k: 'date', l: 'Date du virement', t: 'date', help: it.sav === 'fixed' ? 'Ce montant ne vaut que pour ce mois. Pour changer tous les mois, va dans Réglages › Épargne. Supprime la ligne s’il n’y a pas de virement ce mois-ci.' : 'Compté de cette date jusqu’à la fin du mois budgétaire.' }, { k: 'name', l: 'Libellé' });
    form(it.name + ' — ' + fmonth(it.month), fields, it,
      v => { const n = { ...it, amount: v.amount, date: v.date || it.date, auto: false }; if (it.kind === 'charge' && it.bill && v.date) n.month = cycleOf(v.date);
        if (it.kind === 'charge' && !it.bill && v.date) { if (!inCycle(v.date, it.month)) { toast('Choisis une date dans ce mois budgétaire'); return false; } n.dday = true; }
        if (it.kind === 'saving') { n.name = v.name || it.name; if (it.sav !== 'fixed' && v.date) n.month = cycleOf(v.date); }
        if (it.kind === 'income' && v.date && v.date !== it.date) n.month = isSliding(incTypeOf(it.typeId)) ? v.date.slice(0, 7) : pOf(v.date, incDay(incTypeOf(it.typeId))); put('monthItems', n); },
      () => { if (it.plan && confirm('Supprimer aussi toutes les autres échéances de cet échéancier ?')) S.monthItems.filter(i => i.plan === it.plan).forEach(i => remove('monthItems', i.id)); else remove('monthItems', id); });
  },
  incomeType(id) {
    const t = id ? S.incomeTypes.find(x => x.id === id) : { id: uid(), name: '', variable: false, amount: 0, active: true };
    form(id ? 'Modifier le revenu' : 'Nouveau type de revenu', [
      { k: 'name', l: 'Nom', ph: 'ex. Salaire' },
      { k: 'variable', l: 'Montant variable (je saisis le montant réel chaque mois à réception)', t: 'chk' },
      { k: 'amount', l: 'Montant mensuel (fixe) ou montant habituel (variable)', t: 'money' },
      { k: 'estimate', l: 'Si variable : compter ce montant habituel en attendant le montant réel', t: 'chk', help: 'Décoché (prudent) : le revenu variable n’est compté qu’une fois reçu et saisi. Coché : le montant habituel est compté dès le début du mois, puis remplacé par le montant réel.' },
      { k: 'periodDay', l: 'Période couverte par ce revenu', t: 'select', o: [{ v: '0', l: 'Glissante : 1 mois à partir de la date de prise en compte' }, ...Array.from({ length: 28 }, (_, i) => ({ v: String(i + 1), l: i === 0 ? 'Du 1er à la fin du mois' : `Du ${i + 1} au ${i} du mois suivant` }))], help: 'Glissante : chaque montant compte pendant 1 mois à partir de sa date de prise en compte (le champ « Date de prise en compte » de la saisie, pas le jour où tu le tapes). Prise en compte le 15 → du 15 au 14 du mois suivant, ou jusqu’à la veille de la prise en compte suivante si elle arrive plus tôt. Fixe (ex. salaire versé le 25) : « du 25 au 24 ».' },
      { k: 'active', l: 'Actif', t: 'chk' }], { ...t, periodDay: isSliding(t) ? '0' : String(incDay(t)) },
      v => { if (!v.name) { toast('Nom requis'); return false; } const n = { ...t, ...v, periodDay: +v.periodDay }; put('incomeTypes', n); syncType('income', n); },
      id ? () => { syncType('income', t, true); remove('incomeTypes', id); } : null);
  },
  chargeType(id) {
    const t0 = id ? S.chargeTypes.find(x => x.id === id) : { id: uid(), name: '', amount: 0, active: true };
    const t = { ...t0, amount: isContract(t0) ? amountFor(t0, curYm()) : t0.amount, annivDate: t0.anniv ? (nextAnniv(t0) || '') : '', day: t0.day ? String(t0.day) : '' };
    form(id ? 'Modifier la charge' : 'Nouvelle charge', [
      { k: 'name', l: 'Nom', ph: 'ex. Loyer' },
      { k: 'variable', l: 'Montant variable (facture selon la consommation : électricité, téléphone…)', t: 'chk', help: 'Variable : chaque mois, tu saisis la facture avec sa date de prélèvement (bouton + › Une facture). En attendant, le montant habituel ci-dessous est compté.' },
      { k: 'amount', l: 'Montant mensuel (fixe) ou montant habituel (variable)', t: 'money' },
      { k: 'day', l: 'Jour du prélèvement (charge fixe)', t: 'select', o: [{ v: '', l: 'Non précisé' }, ...Array.from({ length: 31 }, (_, i) => ({ v: String(i + 1), l: 'Le ' + (i + 1) + (i ? '' : 'er') + ' du mois' }))], help: 'Sert au solde du compte et au rapprochement bancaire : la charge est déduite du compte à cette date. Pour ton budget, elle reste répartie sur tout le mois budgétaire.' },
      { k: 'contract', l: 'Contrat révisé chaque année (assurance…)', t: 'chk', help: 'Un mois avant la date anniversaire, l’accueil te demande si le tarif change (bonus, malus, révision).' },
      { k: 'annivDate', l: 'Date anniversaire du contrat (si contrat annuel)', t: 'date', help: isContract(t0) ? `<button type="button" class="btn ghost block" onclick="A.contractRate('${t0.id}')">📑 Nouveau tarif et historique</button>` : '' },
      { k: 'active', l: 'Active', t: 'chk' }], t,
      v => {
        if (!v.name) { toast('Nom requis'); return false; }
        if (v.contract && !v.variable && !v.annivDate) { toast('Indique la date anniversaire du contrat'); return false; }
        const n = { ...t0, name: v.name, variable: v.variable, active: v.active, contract: v.contract && !v.variable, amount: v.amount, day: v.day && !v.variable ? +v.day : 0 };
        delete n.annivDate;
        if (n.contract) {
          n.anniv = v.annivDate.slice(5);
          n.rates = (t0.rates || []).slice();
          if (!n.rates.length) n.rates.push({ from: cycleStart(curYm()), amount: v.amount });
          else { const cur = n.rates.slice().sort((a, b) => a.from.localeCompare(b.from)).filter(x => cycleOf(x.from) <= curYm()).pop() || n.rates[0]; cur.amount = v.amount; }
        }
        put('chargeTypes', n); syncType('charge', n);
      },
      id ? () => { syncType('charge', t, true); remove('chargeTypes', id); } : null);
  },
  contractRate(id) {
    const t = S.chargeTypes.find(x => x.id === id); if (!t) return;
    const N = nextAnniv(t) || today();
    const hist = (t.rates || []).slice().sort((a, b) => a.from.localeCompare(b.from));
    let hh = '<div class="list" style="margin:6px 0 4px">';
    hist.forEach((r, i) => { const prev = hist[i - 1]; const pct = prev && prev.amount ? Math.round((r.amount - prev.amount) / prev.amount * 1000) / 10 : null;
      hh += `<div class="row"><span class="ico">📑</span><div class="mid"><div>${fmt(r.amount)} / mois</div><small>à partir du ${fdate(r.from, { day: 'numeric', month: 'short', year: 'numeric' })}</small></div><div class="amt ${pct > 0 ? 'neg' : pct < 0 ? 'pos' : ''}">${pct === null ? '' : (pct > 0 ? '+' : '') + String(pct).replace('.', ',') + ' %'}</div></div>`; });
    hh += '</div>';
    form('Nouveau tarif — ' + t.name, [
      { k: 'amount', l: 'Nouveau montant mensuel (F CFP)', t: 'money' },
      { k: 'from', l: 'Date du premier prélèvement au nouveau tarif', t: 'date', help: 'Le nouveau montant s’applique à partir du mois budgétaire de ce prélèvement ; les mois d’avant gardent l’ancien. Historique :' + hh }],
      { amount: amountFor(t, cycleOf(N)), from: N },
      v => {
        if (v.amount <= 0) { toast('Indique un montant'); return false; }
        const from = v.from || N, rates = (t.rates || []).filter(r => cycleOf(r.from) !== cycleOf(from)); rates.push({ from, amount: v.amount, set: true });
        const n = { ...t, rates }; put('chargeTypes', n); syncType('charge', n, false, cycleOf(from));
        toast(`Nouveau tarif appliqué à partir du budget de ${fdate(cycleOf(from) + '-01', { month: 'long', year: 'numeric' })}`);
      });
  },
  anaPeriod(p) { ui.ana.p = p; if (p === 'custom' && !ui.ana.from) { const r = anaRange({ p: 'month', ym: ui.ana.ym }); ui.ana.from = r.A; ui.ana.to = today() < r.B ? today() : r.B; } render(); },
  anaMove(n) { ui.ana.ym = addMonths(ui.ana.ym || curYm(), n * ({ month: 1, '3m': 3, year: 12 }[ui.ana.p] || 1)); render(); },
  anaDates(a, b) { if (a) ui.ana.from = a; if (b) ui.ana.to = b; if (ui.ana.from > ui.ana.to) [ui.ana.from, ui.ana.to] = [ui.ana.to, ui.ana.from]; render(); },
  anaCsv() {
    const r = anaRange(), A0 = r.A < S.settings.startDate ? S.settings.startDate : r.A, B0 = r.B > today() ? today() : r.B;
    sheet(`<h3>Export CSV</h3><form id="csvf">
      <div class="two"><label class="f"><span>Du</span><input type="date" name="from" value="${A0}"></label><label class="f"><span>Au</span><input type="date" name="to" value="${B0 < A0 ? A0 : B0}"></label></div>
      <p class="help">Dépenses de ces dates, totaux par catégorie, épargne et récapitulatif des mois budgétaires concernés. Envoie le fichier dans ton Google Drive (dossier « ${DRIVE_FOLDER} › Exports ») ou enregistre-le sur le téléphone (Téléchargements).</p>
      <div class="btns"><button type="button" class="btn" onclick="A.csvGo('drive')">☁️ Google Drive</button><button type="button" class="btn" onclick="A.csvGo('local')">⬇️ Téléphone</button></div>
      <div class="btns"><button type="button" class="btn ghost block" onclick="closeSheet()">Annuler</button></div>
      <p class="help" id="csv-status"></p></form>`);
  },
  async csvGo(dest) {
    const f = $('#csvf'); let a = f.from.value, b = f.to.value; if (!a || !b) { toast('Choisis les deux dates'); return; } if (a > b) [a, b] = [b, a];
    const r = anaRange({ p: 'custom', from: a, to: b }), st = $('#csv-status');
    if (dest === 'local') { try { csvExport(r); closeSheet(); } catch (e) { alert('Export impossible : ' + e.message); } return; }
    try { st.textContent = 'Connexion à Google…'; const name = await csvToDrive(r); closeSheet(); toast('✅ ' + name + ' envoyé sur Google Drive (' + DRIVE_FOLDER + ' › ' + DRIVE_EXPORTS + ')', 5000); }
    catch (e) { console.error(e); st.textContent = '❌ ' + e.message; }
  },
  anaPdf() { document.title = 'Budget Hebdo - Analyse ' + anaRange().label; setTimeout(() => { window.print(); setTimeout(() => document.title = 'Budget Hebdo', 1500); }, 50); },
  contractSame(id) { const t = S.chargeTypes.find(x => x.id === id); if (!t) return; put('chargeTypes', { ...t, annivAck: nextAnniv(t) }); toast('Noté : tarif inchangé cette année'); render(); },
  category(id) {
    const c = id ? S.categories.find(x => x.id === id) : { id: uid(), name: '', icon: '🏷️', keywords: '' };
    form(id ? 'Modifier la catégorie' : 'Nouvelle catégorie', [
      { k: 'name', l: 'Nom', ph: 'ex. Courses' }, { k: 'icon', l: 'Icône (emoji)' },
      { k: 'keywords', l: 'Mots-clés pour reconnaître les tickets (séparés par des virgules)', ph: 'ex. casino,carrefour' },
      { k: 'spread', l: 'Étaler ces dépenses sur la fin du mois budgétaire (ex. Entretien)', t: 'chk', help: 'La case « étaler » sera cochée d’office pour chaque nouvelle dépense de cette catégorie (tu peux la décocher au cas par cas).' }], c,
      v => { if (!v.name) { toast('Nom requis'); return false; } put('categories', { ...c, ...v }); },
      id ? () => { const n = S.expenses.filter(e => e.categoryId === id).length; if (n) { alert(`Impossible : ${n} dépense(s) utilisent cette catégorie. Renomme-la plutôt.`); return; } remove('categories', id); } : null);
  },
  setTheme(v) { S.settings.theme = v; saveSettings(); applyTheme(); },
  setCycle(v) { S.settings.cycleDay = +v; saveSettings(); ui.month = curYm(); toast(+v === 1 ? 'Mois civil' : 'Mois budgétaire du ' + v + ' au ' + (v - 1)); render(); },
  async fileChoose() {
    let h;
    try { flog('ouverture du sélecteur de dossier (lecture)'); h = await window.showDirectoryPicker(); }
    catch (e) { flog('sélecteur fermé : ' + errTxt(e)); alert(e.name === 'AbortError' ? 'Le choix du dossier a été annulé (par toi ou par Chrome). Réessaie, ou choisis un sous-dossier de Documents.' : 'Impossible d’ouvrir le sélecteur : ' + errTxt(e)); render(); return; }
    flog('dossier choisi : « ' + h.name + ' »');
    dirHandle = h; fileState = 'locked';
    // autorisation d'écriture : demandée tout de suite si Chrome l'accepte, sinon par le bouton « Autoriser l'écriture »
    try { const q = await h.queryPermission({ mode: 'readwrite' }); flog('autorisation d’écriture actuelle : ' + q); if (q === 'granted') fileState = 'ok'; else { const r = await h.requestPermission({ mode: 'readwrite' }); flog('réponse à la demande d’écriture : ' + r); if (r === 'granted') fileState = 'ok'; } }
    catch (e) { flog('demande d’écriture reportée (' + errTxt(e) + ')'); }
    try { await dbPut('settings', { id: 'dir', handle: h }); flog('dossier mémorisé'); } catch (e) { flog('mémorisation impossible : ' + errTxt(e)); }
    let existing = null; try { existing = await readDataFrom(h); flog('un fichier ' + FILE_NAME + ' existe déjà dans ce dossier'); } catch (e) { flog('pas de fichier existant (' + (e.name || 'vide') + ')'); }
    try {
      if (existing && existing.data && existing.data.app === 'budget-hebdo' && confirm(`Ce dossier contient déjà un fichier ${FILE_NAME} (enregistré le ${new Date(existing.data.savedAt || existing.data.exportedAt).toLocaleString('fr-FR')}).\n\nOK = charger ces données dans l’application.\nAnnuler = les remplacer par les données actuelles de l’application.`)) {
        await importData(existing.data, existing.getPhoto); applyTheme(); ui.month = curYm(); flog('données chargées depuis le dossier');
      } else if (fileState === 'ok') await fileSync();
    } catch (e) { fileState = 'error'; fileErr = errTxt(e); flog('ÉCHEC : ' + fileErr); }
    render();
    if (fileState === 'locked') { alert(`Dossier « ${h.name} » choisi.\n\nDernière étape : touche le bouton « 🔓 Autoriser l’écriture » et accepte la demande de Chrome.`); return; }
    alert(fileState === 'ok' ? `✅ Dossier « ${h.name} » prêt : le fichier ${FILE_NAME} y est enregistré.` : `⚠️ Écriture impossible dans « ${h.name} ».\n\n${fileErr || 'Autorisation refusée.'}\n\nEssaie un sous-dossier de Documents ou de Téléchargements.`);
  },
  async fileTest() {
    if (!dirHandle) return;
    try {
      if (!(await filePermission(true))) { flog('test : autorisation refusée'); alert('Autorisation refusée par Chrome.'); render(); return; }
      await writeFile(dirHandle, 'test-ecriture.txt', 'Budget Hebdo — test du ' + new Date().toLocaleString('fr-FR')); flog('test : fichier test-ecriture.txt écrit');
      const txt = await (await (await dirHandle.getFileHandle('test-ecriture.txt')).getFile()).text(); flog('test : relecture OK (' + txt.length + ' caractères)');
      fileState = 'ok'; await fileSync();
      alert(fileState === 'ok' ? '✅ Test réussi : test-ecriture.txt et ' + FILE_NAME + ' sont écrits dans « ' + dirHandle.name + ' ».' : '⚠️ Le fichier de test passe, mais pas ' + FILE_NAME + ' :\n' + fileErr);
    } catch (e) { fileState = 'error'; fileErr = errTxt(e); flog('test : ÉCHEC ' + fileErr); alert('⚠️ Test échoué :\n' + fileErr); }
    render();
  },
  async fileUnlock() {
    if (!dirHandle) return;
    try {
      const r = await dirHandle.requestPermission({ mode: 'readwrite' }); flog('réponse à la demande d’écriture : ' + r);
      if (r === 'granted') { fileState = 'ok'; await fileSync(); render(); alert(fileState === 'ok' ? `✅ Écriture autorisée : ${FILE_NAME} est enregistré dans « ${dirHandle.name} ».` : '⚠️ Autorisation donnée, mais écriture impossible :\n' + fileErr); return; }
      render();
      alert('Chrome a refusé l’écriture' + (r === 'denied' ? ' sans te poser la question : il a retenu un refus précédent.' : '.') + '\n\nPour débloquer : dans Chrome, ouvre ⋮ › Paramètres › Paramètres des sites, cherche « Modification de fichiers » (ou « Fichiers »), et retire le blocage pour ce site. Ou attends quelques jours : ce blocage automatique est temporaire.');
    } catch (e) { flog('demande d’écriture impossible : ' + errTxt(e)); alert('Demande impossible : ' + errTxt(e)); render(); }
  },
  async fileLoad() {
    if (!dirHandle || !confirm('Remplacer les données de l’application par celles du fichier du dossier ?')) return;
    try { if (!(await filePermission(true))) { toast('Autorisation refusée'); return; } const r = await readDataFrom(dirHandle); await importData(r.data, r.getPhoto); applyTheme(); ui.month = curYm(); toast('✅ Données rechargées'); render(); }
    catch (e) { alert('Lecture impossible : ' + e.message); }
  },
  async fileStop() { if (!confirm('Arrêter d’enregistrer dans ce dossier ? Le fichier déjà écrit n’est pas supprimé.')) return; dirHandle = null; fileState = 'off'; await dbDel('settings', 'dir'); render(); },
  accountSet() {
    const a = S.settings.account || { amount: '', date: today(), pendingCharges: true };
    const vals = { ...a, amount: a.amount === '' ? '' : Math.abs(a.amount), negative: a.amount < 0 };
    form('Solde du compte bancaire', [
      { k: 'amount', l: 'Solde affiché par ta banque (F CFP)', t: 'money', help: 'Le solde réel de ton compte, tel que ta banque l’affiche.' },
      { k: 'negative', l: 'Le compte est à découvert (solde négatif)', t: 'chk' },
      { k: 'date', l: 'Date de ce solde', t: 'date', help: 'Saisis-le avant d’enregistrer les dépenses du jour : toutes les dépenses à partir de cette date seront déduites.' },
      { k: 'pendingCharges', l: 'Les charges fixes du mois en cours ne sont pas encore prélevées', t: 'chk', help: 'Cochée : les charges du mois budgétaire en cours sont déduites du solde estimé. Décochée : elles sont considérées comme déjà payées. Les factures (charges variables) sont déduites à leur date de prélèvement.' }], vals,
      v => { S.settings.account = { amount: v.negative ? -Math.abs(v.amount) : Math.abs(v.amount), date: v.date || today(), pendingCharges: v.pendingCharges }; saveSettings(); toast('Solde du compte enregistré'); },
      S.settings.account ? () => { delete S.settings.account; saveSettings(); } : null);
  },
  accountDetail() {
    const st = accountState(); if (!st) return A.accountSet();
    const line = (ico, label, sub, amt, cls) => `<div class="row"><span class="ico">${ico}</span><div class="mid"><div>${label}</div>${sub ? `<small>${sub}</small>` : ''}</div><div class="amt ${cls || ''}">${amt}</div></div>`;
    let h = `<h3>Compte bancaire (estimé)</h3><div class="list">`;
    h += line('🏦', 'Solde saisi', 'le ' + fshort(st.date), fmt(st.amount));
    st.incomes.forEach(i => h += line('💶', esc(i.name), 'le ' + fshort(i.date), '+' + fmt(i.amount), 'pos'));
    st.charges.forEach(c => h += c.bill ? line(c.plan ? '📆' : '🧾', esc(c.name), 'prélevé le ' + fshort(c.date), '−' + fmt(c.amount), 'neg') : line('📄', 'Charges fixes', 'budget de ' + fdate(c.ym + '-01', { month: 'long' }), '−' + fmt(c.amount), 'neg'));
    st.savings.forEach(i => h += line(SAV[i.sav].ico, esc(i.name), (i.sav === 'back' ? 'depuis l’épargne' : 'vers l’épargne') + ', le ' + fshort(i.date), (i.sav === 'back' ? '+' : '−') + fmt(i.amount), i.sav === 'back' ? 'pos' : 'neg'));
    h += line('🧾', 'Dépenses saisies', 'depuis le ' + fshort(st.date), '−' + fmt(st.spent), 'neg');
    h += `<div class="row total-row"><span class="ico">=</span><div class="mid"><div>Solde estimé aujourd’hui</div></div><div class="amt ${st.balance < 0 ? 'neg' : 'pos'}">${fmt(st.balance)}</div></div></div>
      <p class="help">C’est une estimation : elle ne connaît que ce qui est saisi dans l’application. Si ta banque affiche un autre montant, touche « Recaler » et saisis le vrai solde.</p>
      <div class="btns"><button class="btn" onclick="A.accountSet()">Recaler le solde</button><button class="btn ghost" onclick="closeSheet()">Fermer</button></div>`;
    sheet(h);
  },
  setCarry(v) { S.settings.carryOver = v; saveSettings(); },
  setStart(v) { if (!v) return; S.settings.startDate = v; saveSettings(); toast('Date de début mise à jour'); },
  setClientId(v) { S.settings.clientId = v.trim(); gToken = null; saveSettings(); toast('Identifiant enregistré'); },
  async backup() {
    try {
      dstat('Connexion à Google…');
      const r = await driveBackup(dstat, !S.settings.driveAuto);
      if (r === 'conflict') { dstat('Le Drive contient une autre version : choisis sur l’accueil.'); go('week'); return; }
      dstat('✅ Sauvegarde terminée'); render();
    } catch (e) { console.error(e); dstat('❌ ' + e.message); }
  },
  async restore() {
    if (!confirm('Remplacer les données de ce téléphone par la sauvegarde Google Drive ?')) return;
    try { dstat('Connexion à Google…'); await driveRestore(dstat); dstat('✅ Restauration terminée'); render(); }
    catch (e) { console.error(e); dstat('❌ ' + e.message); }
  },
  setDriveAuto(v) { S.settings.driveAuto = v; driveQuiet = true; saveSettings(); driveQuiet = false; if (v) { setDirty(true); toast('Synchronisation automatique activée'); A.syncNow(); } else { toast('Synchronisation automatique désactivée'); render(); } },
  /* Connexion (un toucher) puis envoi ; détecte une version différente sur le Drive */
  async syncNow() {
    try { toast('Connexion à Google…'); await token(); driveBusy = true; const r = await driveBackup(() => {}, false); toast(r === 'ok' ? '✅ Google Drive à jour' : 'Le Drive contient une autre version'); }
    catch (e) { console.error(e); toast('❌ ' + e.message, 4000); }
    finally { driveBusy = false; render(); }
  },
  async syncLoad() { try { toast('Chargement depuis Drive…'); await driveRestore(() => {}); toast('✅ Version Drive chargée'); } catch (e) { toast('❌ ' + e.message, 4000); } render(); },
  async syncForce() { if (!confirm('Remplacer le fichier du Drive par les données de ce téléphone ?')) return; try { await token(); await driveBackup(() => {}, true); toast('✅ Drive remplacé par ce téléphone'); } catch (e) { toast('❌ ' + e.message, 4000); } render(); },
  async exportFile() {
    toast('Préparation du fichier…');
    const data = await snapshot(true); const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' })); a.download = `budget-hebdo-${today()}.json`; a.click();
  },
  async importFile(file) {
    if (!file || !confirm('Remplacer les données de ce téléphone par ce fichier ?')) return;
    try { const data = JSON.parse(await file.text()); await importData(data, async p => p.data ? await (await fetch(p.data)).blob() : null); toast('✅ Import terminé'); render(); }
    catch (e) { alert('Import impossible : ' + e.message); }
  },
  async checkUpdate() {
    toast('Recherche d’une mise à jour…');
    try {
      const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update();
      const res = await fetch('app.js', { cache: 'no-store' }); const txt = await res.text();
      const v = (txt.match(/APP_VERSION = '([\d.]+)'/) || [])[1];
      if (v && v !== APP_VERSION) { toast('Nouvelle version ' + v + ', redémarrage…'); setTimeout(() => location.reload(), 1200); }
      else toast('Tu as déjà la dernière version (v' + APP_VERSION + ')');
    } catch { toast('Pas de connexion internet'); }
  },
  async install() { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; render(); }
};
window.A = A; window.go = go; window.closeSheet = closeSheet;

/* ---------- Thème ---------- */
function applyTheme() {
  let t = (S.settings && S.settings.theme) || 'slate';
  if (t === 'auto') t = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = t === 'light' ? '#f5f3fc' : t === 'slate' ? '#0F2428' : '#140f2e';
}

/* ---------- Démarrage ---------- */
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => go(b.dataset.tab));
$('#fab').onclick = () => sheet(`<h3>Ajouter</h3>
  <div class="choice">
    <button class="choice-btn" onclick="A.expense()"><span>🧾</span><b>Une dépense</b><small>courses, carburant, ticket photo…</small></button>
    <button class="choice-btn" onclick="A.addIncome(curYm(), (pendingVariable(curYm())[0] || {}).id)"><span>💶</span><b>Un revenu reçu</b><small>revenu complémentaire, prime, remboursement…</small></button>
    <button class="choice-btn" onclick="A.addBill()"><span>🧾</span><b>Une facture</b><small>électricité, téléphone… à montant variable</small></button>
    <button class="choice-btn" onclick="A.savingMenu()"><span>🐷</span><b>Un mouvement d’épargne</b><small>retour d’épargne ou épargne exceptionnelle</small></button>
  </div>`);
(async function start() {
  db = await openDB();
  S.settings = await dbGet('settings', 'main');
  if (!S.settings) defaults();
  else for (const s of LIST_STORES) S[s] = await dbAll(s);
  S.settings.months = S.settings.months || {};
  await fileInit();
  ui.month = curYm();
  applyTheme();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    const hadController = !!navigator.serviceWorker.controller; let reloaded = false;
    // Quand une nouvelle version s'installe, on recharge une fois pour l'afficher
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
  }
  render();
  window.addEventListener('online', () => driveSync());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { driveSync(); refreshSyncBanner(); } });
})();
