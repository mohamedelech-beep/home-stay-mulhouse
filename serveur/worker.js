/* Réservation directe Home & Stay Mulhouse : relie le site, Stripe et Smoobu (Cloudflare Worker).

   POST /reserver  relit prix, nuits minimum et nuits libres dans Smoobu, puis ouvre un paiement Stripe.
   POST /stripe    appelé par Stripe quand la carte est autorisée : crée la réservation dans Smoobu,
                   puis débite. Si Smoobu refuse (dates prises), la carte est libérée sans débit.
   GET  /etat      indique au site où en est le paiement. Ne renvoie aucune donnée personnelle.

   Toutes les 15 min : cherche les réservations du site annulées dans Smoobu et rembourse selon ANNULATION.

   Secrets à saisir dans Cloudflare, jamais ici : SMOOBU_API_KEY, SMOOBU_API_SECRET, STRIPE_SECRET, STRIPE_PUBLIC, STRIPE_WEBHOOK.
   STRIPE_SECRET : clé limitée (rk_…), droits d'écriture sur Checkout Sessions, PaymentIntents et Charges/Refunds seulement.
   Réglages publics (wrangler.toml) : MODE, SITE, ORIGINES, CANAL, AJUSTEMENT (prix du site en % du prix de base Smoobu, arrondi à l'euro).

   Mode test : avec une clé Stripe de test, RIEN n'est écrit dans Smoobu. L'écriture ne s'active
   qu'avec une clé Stripe réelle, pour ne jamais débiter sans réserver, ni bloquer des dates pour un test. */

const LOGEMENTS = {
  3588352: { nom: 'Spacieux & Moderne', pax: 4 },
  3246087: { nom: 'Standing & Confort', pax: 4 },
  2646818: { nom: "L'Élégant", pax: 4 },
};
/* Mêmes valeurs que SITE.taxe dans index.html */
const TAXE = { taux: .05, plafond: 4, additionnelle: .1 };
/* Annulation : tout est rendu jusqu'à 5 jours avant l'arrivée, ensuite la taxe de séjour seulement.
   Même valeur que SITE.annulation dans index.html. */
const ANNULATION = 5;
/* Tarif non remboursable : 10 % de moins sur les nuits, si l'arrivée est dans plus de ANNULATION jours. Même valeur que SITE.remise dans index.html. */
const REMISE = .1;
const NR = { fr: 'tarif non remboursable', de: 'nicht erstattbarer Tarif', en: 'non-refundable rate', it: 'tariffa non rimborsabile', nl: 'niet-terugbetaalbaar tarief' };
/* Options payantes, en centimes : mêmes prix que OPT dans index.html. Jamais soumises à la taxe de séjour. */
const OPTIONS = {
  tot: { prix: 2000, fr: 'Arrivée anticipée, dès 13 h', de: 'Frühere Anreise, ab 13 Uhr', en: 'Early check-in, from 1 pm', it: 'Arrivo anticipato, dalle 13', nl: 'Vroeg inchecken, vanaf 13 uur' },
  tard: { prix: 2000, fr: "Départ tardif, jusqu'à 13 h", de: 'Spätere Abreise, bis 13 Uhr', en: 'Late check-out, until 1 pm', it: 'Partenza posticipata, fino alle 13', nl: 'Laat uitchecken, tot 13 uur' },
  bag: { prix: 1000, fr: 'Dépôt de bagages', de: 'Gepäckaufbewahrung', en: 'Luggage storage', it: 'Deposito bagagli', nl: 'Bagageopslag' },
  ani: { prix: 2000, fr: 'Animal', de: 'Haustier', en: 'Pet', it: 'Animale', nl: 'Huisdier' },
};
const LANGUES = ['fr', 'de', 'en', 'it', 'nl'];

const reel = env => /^(sk|rk)_live_/.test(env.STRIPE_SECRET || '');
const veille = k => new Date(Date.parse(k + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
const jourSuivant = k => new Date(Date.parse(k + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
const vraieDate = k => /^\d{4}-\d\d-\d\d$/.test(k) && !isNaN(Date.parse(k)) && new Date(k + 'T12:00:00Z').toISOString().slice(0, 10) === k;
const jourParis = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(d);
const aujourdhui = () => jourParis(new Date());
const nuits = (x, y) => { const r = []; for (let k = x; k < y && r.length < 100; k = jourSuivant(k)) r.push(k); return r; };
const jma = (k, l) => new Intl.DateTimeFormat({ fr: 'fr-FR', de: 'de-DE', en: 'en-GB', it: 'it-IT', nl: 'nl-NL' }[l], { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(k + 'T12:00:00Z'));
/* Même règle que dans index.html */
const mail = v => v.length <= 120 && /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}$/i.test(v);
const pause = ms => new Promise(r => setTimeout(r, ms));
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const octets = s => new TextEncoder().encode(s);
const signer = async (secret, texte) => crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', octets(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), octets(texte));

class Refus extends Error { constructor(code, plus) { super(code); this.code = code; this.plus = plus; } }

/* ---------- Smoobu ---------- */
async function smoobu(env, methode, chemin, params = [], corps) {
  const q = params.map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)]).sort((a, b) => a[0] < b[0] ? -1 : 1).map(p => p.join('=')).join('&');
  const body = corps ? JSON.stringify(corps) : '', heure = new Date().toISOString().replace(/\.\d+Z$/, 'Z'), nonce = crypto.randomUUID();
  const texte = [methode, chemin, q, heure, nonce, hex(await crypto.subtle.digest('SHA-256', octets(body))), env.SMOOBU_API_KEY].join('\n');
  const signature = btoa(String.fromCharCode(...new Uint8Array(await signer(env.SMOOBU_API_SECRET, texte))));
  const r = await fetch('https://login.smoobu.com' + chemin + (q ? '?' + q : ''), {
    method: methode, body: body || undefined,
    headers: { 'X-API-Key': env.SMOOBU_API_KEY, 'X-Timestamp': heure, 'X-Nonce': nonce, 'X-Signature': signature, 'Content-Type': 'application/json' },
  });
  return { statut: r.status, data: await r.json().catch(() => null) };
}

async function devis(env, id, x, y, p, options, nr) {
  const r = await smoobu(env, 'GET', '/api/rates', [['apartments[]', id], ['start_date', options.includes('tot') ? veille(x) : x], ['end_date', y]]);
  const jours = r.statut === 200 && r.data?.data?.[id];
  if (!jours) throw new Error('Smoobu, lecture des prix : ' + r.statut);
  const liste = nuits(x, y);
  if (liste.some(k => !(jours[k]?.available > 0))) throw new Refus('dates');
  const mini = jours[x].min_length_of_stay || 1;
  if (liste.length < mini) throw new Refus('mini', { mini });
  /* Arrivée anticipée ou départ tardif : personne ne doit dormir là la veille, ni le soir du départ. */
  if (options.includes('tot') && !(jours[veille(x)]?.available > 0) || options.includes('tard') && !(jours[y]?.available > 0)) throw new Refus('options');
  let heb = 0, taxe = 0;
  for (const k of liste) {
    const plein = Math.round(Number(jours[k].price) * (1 + Number(env.AJUSTEMENT || 0) / 100) * (env.AJUSTEMENT ? 1 : 100)) / (env.AJUSTEMENT ? 1 : 100), prix = nr ? Math.round(plein * (1 - REMISE) * 100) / 100 : plein;
    if (!(prix > 0)) throw new Refus('dates');
    heb += prix; taxe += p * Math.min(TAXE.taux * prix / p, TAXE.plafond) * (1 + TAXE.additionnelle);
  }
  const taxeC = Math.round(taxe * 100 + 1e-6), sejour = Math.round((heb + taxeC / 100) * 100);
  return { sejour, total: sejour + options.reduce((n, k) => n + OPTIONS[k].prix, 0), taxe: taxeC, nuits: liste.length };
}

/* ---------- Stripe ---------- */
async function stripe(env, methode, chemin, champs, cle) {
  const r = await fetch('https://api.stripe.com/v1/' + chemin, {
    method: methode, body: champs ? new URLSearchParams(champs).toString() : undefined,
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET, 'Stripe-Version': '2026-12-16.endive', 'Content-Type': 'application/x-www-form-urlencoded', ...(cle ? { 'Idempotency-Key': cle } : {}) },
  });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error('Stripe : ' + (data.error?.code || data.error?.type || r.status)), { stripe: data.error });
  return data;
}

async function signatureValide(env, brut, entete) {
  const parts = (entete || '').split(',').map(p => p.split('=')), t = parts.find(p => p[0] === 't')?.[1];
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const attendu = hex(await signer(env.STRIPE_WEBHOOK, t + '.' + brut));
  return parts.some(([k, v]) => {
    if (k !== 'v1' || v.length !== attendu.length) return false;
    let d = 0; for (let i = 0; i < v.length; i++) d |= v.charCodeAt(i) ^ attendu.charCodeAt(i);
    return d === 0;
  });
}

/* ---------- Étapes ---------- */
async function reserver(env, d) {
  const txt = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
  const id = String(d.id), a = Object.hasOwn(LOGEMENTS, id) && LOGEMENTS[id], x = String(d.x), y = String(d.y), p = Number(d.p);
  const c = { prenom: txt(d.prenom, 60), nom: txt(d.nom, 60), email: txt(d.email, 120), tel: txt(d.tel, 30), message: txt(d.message, 400), heure: txt(d.heure, 5) };
  if (!a || !vraieDate(x) || !vraieDate(y) || y <= x || x < aujourdhui() || !Number.isInteger(p) || p < 1 || p > a.pax || nuits(x, y).length > 90) throw new Refus('demande');
  const options = Object.keys(OPTIONS).filter(k => Array.isArray(d.options) && d.options.includes(k));
  if (!c.prenom || !c.nom || !mail(c.email) || !/^\+[1-9]\d{7,14}$/.test(c.tel) || !(options.includes('tot') ? /^1[3-5]:00$/ : /^(1[6-9]|2[0-3]):00$/).test(c.heure)) throw new Refus('coordonnees');
  const nr = d.tarif === 'nr';
  if (nr && Math.round((Date.parse(x) - Date.parse(aujourdhui())) / 864e5) <= ANNULATION) throw new Refus('demande');
  const v = await devis(env, id, x, y, p, options, nr);
  if (v.total !== Number(d.vu)) throw new Refus('prix', { total: v.total });
  const langue = LANGUES.includes(d.langue) ? d.langue : 'en';
  const meta = { id, x, y, p, total: v.total, taxe: v.taxe, options: options.join(','), tarif: nr ? 'nr' : 'flex', langue, ...c };
  const s = await stripe(env, 'POST', 'checkout/sessions', {
    mode: 'payment', ui_mode: 'embedded_page', integration_identifier: 'home_stay_site_kqzrvmtb', locale: langue, customer_email: c.email,
    /* Moyens de paiement choisis dans le tableau de bord Stripe ; seuls ceux qui savent autoriser puis débiter s'affichent. */
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    'line_items[0][quantity]': 1, 'line_items[0][price_data][currency]': 'eur', 'line_items[0][price_data][unit_amount]': v.sejour,
    'line_items[0][price_data][product_data][name]': `${a.nom}, ${jma(x, langue)} → ${jma(y, langue)}${nr ? ', ' + NR[langue] : ''}`,
    ...Object.fromEntries(options.flatMap((k, i) => [['quantity', 1], ['price_data][currency', 'eur'], ['price_data][unit_amount', OPTIONS[k].prix], ['price_data][product_data][name', OPTIONS[k][langue]]].map(([c, w]) => [`line_items[${i + 1}][${c}]`, w]))),
    'payment_intent_data[capture_method]': 'manual', 'payment_intent_data[receipt_email]': c.email,
    'payment_intent_data[description]': `${a.nom}, ${jma(x, 'fr')} au ${jma(y, 'fr')}`,
    return_url: env.SITE + '?s={CHECKOUT_SESSION_ID}#merci',
    ...Object.fromEntries(Object.entries(meta).map(([k, w]) => [`payment_intent_data[metadata][${k}]`, String(w)])),
  });
  return { secret: s.client_secret, cle: env.STRIPE_PUBLIC };
}

/* La réservation porte le n° de paiement dans sa note : si Stripe rappelle deux fois, on la retrouve au lieu d'en créer une autre. */
async function retrouver(env, pi) {
  const m = pi.metadata, r = await smoobu(env, 'GET', '/api/reservations', [['apartmentId', m.id], ['from', m.x], ['to', m.y], ['pageSize', 100]]);
  if (r.statut !== 200) throw new Error('Smoobu, lecture des réservations : ' + r.statut);
  return r.data?.bookings?.find(b => String(b.notice || '').includes(pi.id))?.id;
}

async function creer(env, pi) {
  const m = pi.metadata;
  if (!reel(env)) return 'test';
  const deja = await retrouver(env, pi);
  if (deja) return deja;
  const r = await smoobu(env, 'POST', '/api/reservations', [], {
    arrivalDate: m.x, departureDate: m.y, apartmentId: Number(m.id), channelId: Number(env.CANAL || 70),
    firstName: m.prenom, lastName: m.nom, email: m.email, phone: m.tel, adults: Number(m.p), children: 0, arrivalTime: m.heure,
    price: m.total / 100, priceStatus: 1, language: m.langue,
    notice: `${m.message ? m.message + ' | ' : ''}Réservé sur le site. ${m.tarif === 'nr' ? 'TARIF NON REMBOURSABLE (-10 %). ' : ''}${m.options ? 'OPTIONS PAYÉES : ' + m.options.split(',').map(k => OPTIONS[k].fr).join(' ; ') + '. ' : ''}Dont taxe de séjour ${(m.taxe / 100).toFixed(2)} €. Paiement Stripe ${pi.id}`,
  });
  if (r.statut < 300 && r.data?.id) return r.data.id;
  if (r.statut !== 400) throw new Error('Smoobu, création : ' + r.statut);
  await pause(2000);
  const nous = await retrouver(env, pi);
  if (!nous) console.error('Smoobu a refusé la réservation', pi.id, JSON.stringify(r.data?.validation_messages || ''));
  return nous || null;
}

async function finaliser(env, piId) {
  const pi = await stripe(env, 'GET', 'payment_intents/' + piId);
  if (pi.status !== 'requires_capture' || !pi.metadata.id) return;
  const resa = pi.metadata.smoobu || await creer(env, pi);
  if (!resa) return void await stripe(env, 'POST', `payment_intents/${piId}/cancel`, {}, 'annule-' + piId);
  if (!pi.metadata.smoobu) await stripe(env, 'POST', 'payment_intents/' + piId, { 'metadata[smoobu]': resa });
  try { await stripe(env, 'POST', `payment_intents/${piId}/capture`, {}, 'debit-' + piId); }
  catch (e) {
    const n = await stripe(env, 'GET', 'payment_intents/' + piId);
    if (n.status === 'succeeded') return;
    /* Autorisation perdue : pas de débit possible, on libère les dates. */
    if (n.status === 'canceled' && resa !== 'test') { const r = await smoobu(env, 'DELETE', '/api/reservations/' + resa); if (r.statut < 300) return; }
    throw e;
  }
}

/* ---------- Annulations ---------- */
async function rembourser(env, b, actives) {
  const piId = /Paiement Stripe (pi_\w+)\s*$/.exec(b.notice || '')?.[1];
  /* Réservation déplacée ou recréée avec le même paiement : ce n'est pas une annulation. */
  if (!piId || actives.some(n => n.includes(piId))) return;
  const pi = await stripe(env, 'GET', `payment_intents/${piId}?expand[]=latest_charge`), m = pi.metadata;
  if (pi.status !== 'succeeded' || m.smoobu !== String(b.id) || m.rembourse || pi.latest_charge?.amount_refunded > 0) return;
  /* Date retenue : la plus favorable au voyageur entre le moment où Smoobu note l'annulation et maintenant. */
  const note = String(b.modifiedAt || b['modified-at'] || '').slice(0, 10), ici = aujourdhui(), le = vraieDate(note) && note < ici ? note : ici;
  const avant = Math.round((Date.parse(b.arrival) - Date.parse(le)) / 864e5), montant = avant >= ANNULATION && m.tarif !== 'nr' ? pi.amount_received : Number(m.taxe);
  if (!(montant > 0)) return;
  await stripe(env, 'POST', 'refunds', { payment_intent: piId, amount: montant, reason: 'requested_by_customer', 'metadata[smoobu]': b.id, 'metadata[jours_avant]': avant }, 'rembourse-' + piId);
  await stripe(env, 'POST', 'payment_intents/' + piId, { 'metadata[rembourse]': montant });
  console.log('Remboursement', piId, montant, avant + ' j avant');
}

async function annulations(env) {
  if (!reel(env) || env.MODE !== 'reel') return; /* en essai, aucune réservation du site n'existe dans Smoobu */
  const depuis = jourParis(new Date(Date.now() - 3 * 864e5)), tout = [];
  for (let page = 1, n = 1; page <= n && page <= 20; page++) {
    const r = await smoobu(env, 'GET', '/api/reservations', [['modifiedFrom', depuis], ['showCancellation', 'true'], ['pageSize', 100], ['page', page]]);
    if (r.statut !== 200 || !Array.isArray(r.data?.bookings)) throw new Error('Smoobu, lecture des annulations : ' + r.statut);
    tout.push(...r.data.bookings); n = r.data.page_count || 1;
  }
  const annule = b => b.type === 'cancellation', actives = tout.filter(b => !annule(b)).map(b => String(b.notice || ''));
  for (const b of tout.filter(annule)) try { await rembourser(env, b, actives); } catch (e) { console.error('Remboursement à vérifier', b.id, e.message); }
}

async function etat(env, s) {
  if (!/^cs_(test|live)_\w{10,200}$/.test(s || '')) throw new Refus('demande');
  const x = await stripe(env, 'GET', `checkout/sessions/${s}?expand[]=payment_intent`), pi = x.payment_intent;
  if (x.status === 'open') return { etat: 'ouvert' };
  if (!pi || pi.status === 'canceled') return { etat: 'refus' };
  const m = pi.metadata;
  return { etat: pi.status === 'succeeded' ? 'ok' : 'attente', id: m.id, x: m.x, y: m.y, p: +m.p, total: +m.total, options: (m.options || '').split(',').filter(Boolean), tarif: m.tarif || 'flex', test: !reel(env) };
}

export default {
  async scheduled(_, env) { await annulations(env); },
  async fetch(req, env) {
    const u = new URL(req.url), origine = req.headers.get('Origin') || '', permis = (env.ORIGINES || '').split(',').map(o => o.trim()).includes(origine);
    const cors = permis ? { 'Access-Control-Allow-Origin': origine, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', Vary: 'Origin' } : {};
    const rep = (o, statut = 200) => new Response(JSON.stringify(o), { status: statut, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
    try {
      /* Une clé réelle n'est acceptée qu'avec MODE = "reel" dans wrangler.toml. */
      if (reel(env) !== (env.MODE === 'reel')) throw new Error('MODE et clé Stripe ne correspondent pas');
      if (u.pathname === '/stripe' && req.method === 'POST') {
        const brut = await req.text();
        if (!await signatureValide(env, brut, req.headers.get('Stripe-Signature'))) return rep({ erreur: 'signature' }, 400);
        const e = JSON.parse(brut);
        if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(e.type) && e.data.object.payment_intent) await finaliser(env, e.data.object.payment_intent);
        return rep({ ok: true });
      }
      if (!permis) return rep({ erreur: 'origine' }, 403);
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (u.pathname === '/reserver' && req.method === 'POST') return rep(await reserver(env, await req.json().catch(() => { throw new Refus('demande'); }) || {}));
      if (u.pathname === '/etat' && req.method === 'GET') return rep(await etat(env, u.searchParams.get('s')));
      return rep({ erreur: 'introuvable' }, 404);
    } catch (e) {
      if (e instanceof Refus) return rep({ erreur: e.code, ...e.plus }, 409);
      console.error(e.message);
      return rep({ erreur: 'panne' }, 502); /* pour Stripe : il rappellera plus tard */
    }
  },
};
