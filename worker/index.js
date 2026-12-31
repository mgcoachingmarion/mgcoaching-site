// Worker du site : sert les pages statiques (assets) et la route POST /api/cahiers.
// /api/cahiers reçoit l'e-mail saisi dans le pop-up de la page Cahiers et crée le contact dans Brevo ;
// une automatisation Brevo (« contact ajouté à la liste ») envoie ensuite l'e-mail avec le lien de la ressource.
// Le lien de la ressource n'existe que dans cet e-mail : ni ce fichier ni le site ne le connaissent.
//
// Réglages côté Cloudflare (Workers > mgcoaching > Settings > Variables and Secrets) :
//   BREVO_API_KEY            secret, clé API Brevo (jamais dans le dépôt)
// Réglage dans wrangler.jsonc : BREVO_NEWSLETTER_LIST_ID (0 = pas encore de liste Newsletter).
import ressources from '../cahiers/ressources.json';

const ORIGINE = 'https://mgcoaching.io';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/cahiers') return cahiers(request, env, ctx);
    if (url.pathname === '/api/portrait') return portrait(request, env, ctx);
    return env.ASSETS.fetch(request);
  }
};

// E-mail d'alerte à Marion, envoyé par Brevo à l'adresse NOTIFICATION_EMAIL de wrangler.jsonc (vide = pas d'alerte).
// Il part après la réponse au visiteur (ctx.waitUntil) et un échec est seulement noté dans les logs.
async function notifier(env, sujet, lignes) {
  if (!env.NOTIFICATION_EMAIL) return;
  try {
    const envoi = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: 'Site MG.Coaching', email: 'contact@mgcoaching.io' },
        to: [{ email: env.NOTIFICATION_EMAIL }],
        subject: sujet,
        textContent: lignes.join('\n')
      })
    });
    if (!envoi.ok) console.error('Alerte non envoyée', envoi.status, await envoi.text());
  } catch (e) {
    console.error('Alerte non envoyée', e);
  }
}

function reponse(status, donnees) {
  return new Response(JSON.stringify(donnees), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function cahiers(request, env, ctx) {
  if (request.method !== 'POST') return reponse(405, { erreur: 'methode' });
  // Seul le site lui-même peut appeler la route (pas d'en-tête CORS : les autres origines sont refusées)
  if (request.headers.get('Origin') !== ORIGINE) return reponse(403, { erreur: 'origine' });

  // 5 demandes par minute et par adresse IP (binding LIMITE_CAHIERS de wrangler.jsonc)
  if (env.LIMITE_CAHIERS) {
    const ip = request.headers.get('CF-Connecting-IP') || 'inconnue';
    const { success } = await env.LIMITE_CAHIERS.limit({ key: ip });
    if (!success) return reponse(429, { erreur: 'trop-de-demandes' });
  }

  let corps;
  try {
    if (Number(request.headers.get('Content-Length') || 0) > 2000) throw new Error('trop long');
    corps = await request.json();
  } catch {
    return reponse(400, { erreur: 'corps' });
  }
  const email = typeof corps.email === 'string' ? corps.email.trim().toLowerCase() : '';
  const newsletter = corps.newsletter === true;
  if (corps.honeypot) return reponse(400, { erreur: 'honeypot' });
  if (!EMAIL.test(email) || email.length > 254) return reponse(400, { erreur: 'email' });
  const ressource = ressources.find(r => r.id === corps.resourceId);
  if (!ressource) return reponse(400, { erreur: 'ressource' });

  const listeNewsletter = Number(env.BREVO_NEWSLETTER_LIST_ID) || 0;
  if (!env.BREVO_API_KEY || !ressource.brevoListId || (newsletter && !listeNewsletter)) {
    console.error('Configuration Brevo incomplète', { ressource: ressource.id, cle: !!env.BREVO_API_KEY, listeNewsletter });
    return reponse(500, { erreur: 'configuration' });
  }

  // Preuve du consentement : ressource d'origine, date, et case newsletter.
  // Les attributs newsletter ne sont écrits que si la case est cochée, pour ne jamais effacer un consentement donné plus tôt.
  const aujourdhui = new Date().toISOString().slice(0, 10);
  const attributs = { CAHIER: ressource.id, DATE_CAHIER: aujourdhui };
  const listes = [ressource.brevoListId];
  if (newsletter) {
    attributs.NL_CONSENTEMENT = aujourdhui;
    attributs.NL_SOURCE = 'Cahier ' + ressource.id;
    listes.push(listeNewsletter);
  }

  try {
    const brevo = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, attributes: attributs, listIds: listes, updateEnabled: true })
    });
    if (!brevo.ok) {
      console.error('Brevo a refusé la demande', brevo.status, await brevo.text());
      return reponse(500, { erreur: 'brevo' });
    }
  } catch (e) {
    console.error('Brevo injoignable', e);
    return reponse(500, { erreur: 'brevo' });
  }
  ctx.waitUntil(notifier(env, 'Nouvelle demande : ' + ressource.titre, [
    'Ressource : ' + ressource.titre,
    'E-mail : ' + email,
    'Case newsletter : ' + (newsletter ? 'cochée' : 'non cochée')
  ]));
  return reponse(200, { ok: true });
}

// Quiz « Où en êtes-vous ? » (page /mon-portrait) : POST /api/portrait
// Reçoit l'e-mail, le portrait obtenu, l'offre conseillée et le consentement (jamais les réponses détaillées),
// crée le contact dans la liste Brevo du portrait ; une automatisation Brevo par liste envoie le PDF puis les deux relances.
// Listes : variable BREVO_PORTRAIT_LISTS de wrangler.jsonc (identifiant de portrait -> numéro de liste Brevo, 0 = pas encore créée).
// Attributs Brevo à créer avant la mise en ligne : PORTRAIT (texte), OFFRE_CONSEILLEE (texte), QUIZ_DATE (date).
const OFFRES = ['accalmie', 'recit', 'les-deux'];

async function portrait(request, env, ctx) {
  if (request.method !== 'POST') return reponse(405, { erreur: 'methode' });
  if (request.headers.get('Origin') !== ORIGINE) return reponse(403, { erreur: 'origine' });

  if (env.LIMITE_CAHIERS) {
    const ip = request.headers.get('CF-Connecting-IP') || 'inconnue';
    const { success } = await env.LIMITE_CAHIERS.limit({ key: ip });
    if (!success) return reponse(429, { erreur: 'trop-de-demandes' });
  }

  let corps;
  try {
    if (Number(request.headers.get('Content-Length') || 0) > 2000) throw new Error('trop long');
    corps = await request.json();
  } catch {
    return reponse(400, { erreur: 'corps' });
  }
  const email = typeof corps.email === 'string' ? corps.email.trim().toLowerCase() : '';
  if (corps.honeypot) return reponse(400, { erreur: 'honeypot' });
  if (!EMAIL.test(email) || email.length > 254) return reponse(400, { erreur: 'email' });
  if (corps.consent !== true) return reponse(400, { erreur: 'consentement' });
  if (!OFFRES.includes(corps.offre)) return reponse(400, { erreur: 'offre' });

  let listes = env.BREVO_PORTRAIT_LISTS;
  if (typeof listes === 'string') { try { listes = JSON.parse(listes); } catch { listes = {}; } }
  listes = listes || {};
  if (typeof corps.portrait !== 'string' || !Object.prototype.hasOwnProperty.call(listes, corps.portrait)) return reponse(400, { erreur: 'portrait' });
  const liste = Number(listes[corps.portrait]) || 0;
  if (!env.BREVO_API_KEY || !liste) {
    console.error('Configuration Brevo incomplète (portrait)', { portrait: corps.portrait, cle: !!env.BREVO_API_KEY, liste });
    return reponse(500, { erreur: 'configuration' });
  }

  const attributs = { PORTRAIT: corps.portrait, OFFRE_CONSEILLEE: corps.offre, QUIZ_DATE: new Date().toISOString().slice(0, 10) };
  const entetes = { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' };
  try {
    // Une adresse déjà désinscrite (liste d'exclusion Brevo) n'est pas réactivée automatiquement :
    // Brevo ne lui enverrait rien, et la personne croirait que le cahier est parti.
    const existant = await fetch('https://api.brevo.com/v3/contacts/' + encodeURIComponent(email) + '?identifierType=email_id', { headers: entetes });
    if (existant.ok) {
      const fiche = await existant.json();
      if (fiche.emailBlacklisted) return reponse(409, { erreur: 'desinscrit' });
    } else if (existant.status !== 404) {
      console.error('Brevo : lecture du contact impossible (portrait)', existant.status);
      return reponse(500, { erreur: 'brevo' });
    }
    const brevo = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: entetes,
      body: JSON.stringify({ email, attributes: attributs, listIds: [liste], updateEnabled: true })
    });
    if (!brevo.ok) {
      console.error('Brevo a refusé la demande (portrait)', brevo.status, await brevo.text());
      return reponse(500, { erreur: 'brevo' });
    }
    // Si la personne refait le quiz et obtient un autre portrait, on la retire des autres listes portrait
    // pour qu'elle ne reçoive pas deux séries d'e-mails. Sans importance si cela échoue.
    const autres = Object.entries(listes).filter(([cle, id]) => cle !== corps.portrait && Number(id) > 0).map(([, id]) => Number(id));
    if (autres.length) {
      await fetch('https://api.brevo.com/v3/contacts/' + encodeURIComponent(email) + '?identifierType=email_id', {
        method: 'PUT', headers: entetes, body: JSON.stringify({ unlinkListIds: autres })
      }).catch(() => {});
    }
  } catch (e) {
    console.error('Brevo injoignable (portrait)', e);
    return reponse(500, { erreur: 'brevo' });
  }
  ctx.waitUntil(notifier(env, 'Nouveau quiz : portrait ' + corps.portrait, [
    'Quiz « Où en êtes-vous ? »',
    'E-mail : ' + email,
    'Portrait : ' + corps.portrait,
    'Offre conseillée : ' + corps.offre
  ]));
  return reponse(200, { ok: true });
}
