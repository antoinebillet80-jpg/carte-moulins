import {
  GPX_FILE_ID,
  HttpError,
  assertCanEditAt,
  canEdit,
  diffWaypoints,
  driveRequest,
  findOrCreatePhotosFolder,
  getServiceAccessToken,
  grantFor,
  json,
  loadPermissions,
  parseWaypoints,
  uploadPhotoToDrive,
  verifyToken,
} from '../../shared/lib.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

const authenticate = async (request, env) => {
  const header = request.headers.get('Authorization');
  const token = header?.startsWith('Bearer ')
    ? header.slice(7)
    : new URL(request.url).searchParams.get('token');
  return verifyToken(token, env.SESSION_SECRET);
};

const sanitizeName = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

const timestamp = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.toISOString().slice(0, 10).replace(/-/g, '')}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

const handlers = {
  async getUser({ user }) {
    return json({ id: user.id, displayName: user.displayName, email: user.email });
  },

  async getGpx({ accessToken }) {
    const response = await driveRequest(accessToken, `${DRIVE_API}/files/${GPX_FILE_ID}?alt=media`);
    return new Response(await response.text(), { headers: { 'Content-Type': 'application/gpx+xml' } });
  },

  async saveGpx({ accessToken, grant, request }) {
    const { gpx } = await request.json();
    if (typeof gpx !== 'string') throw new HttpError(400, 'Données invalides');

    const proposed = parseWaypoints(gpx);
    const current = await (await driveRequest(accessToken, `${DRIVE_API}/files/${GPX_FILE_ID}?alt=media`)).text();
    const { removed, added } = diffWaypoints(parseWaypoints(current), proposed);
    if (removed.length === 0 && added.length === 0) {
      return json({ id: GPX_FILE_ID, message: 'Aucun changement' });
    }

    for (const point of [...removed, ...added]) {
      await assertCanEditAt(grant, point.lat, point.lon, point.name);
    }

    await driveRequest(accessToken, `${DRIVE_UPLOAD}/files/${GPX_FILE_ID}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/gpx+xml' },
      body: gpx,
    });
    return json({ id: GPX_FILE_ID, message: 'Fichier mis à jour' });
  },

  async getPermissions({ grant }) {
    return json({ canEdit: canEdit(grant), all: grant.all, departments: [...grant.departments].sort() });
  },

  async getPhoto({ accessToken, fileId }) {
    const response = await driveRequest(accessToken, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`);
    return new Response(await response.arrayBuffer(), {
      headers: {
        'Content-Type': response.headers.get('Content-Type') || 'image/jpeg',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  },

  // Le fichier arrive en binaire (corps de la requête), les infos du moulin dans l'adresse
  async uploadPhoto({ accessToken, grant, request }) {
    const params = new URL(request.url).searchParams;
    const mouleName = params.get('mouleName');
    const fileName = params.get('fileName');
    if (!mouleName || !fileName) {
      throw new HttpError(400, 'Données manquantes');
    }
    await assertCanEditAt(grant, Number(params.get('lat')), Number(params.get('lon')), mouleName);

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length === 0) throw new HttpError(400, 'Fichier vide');
    if (bytes.length > MAX_PHOTO_BYTES) throw new HttpError(413, 'Photo trop lourde (25 Mo maximum)');
    const mimeType = request.headers.get('Content-Type') || 'image/jpeg';

    const extension = fileName.split('.').pop();
    const newFileName = `moulin_${sanitizeName(mouleName)}_${timestamp()}.${extension}`;
    const folderId = await findOrCreatePhotosFolder(accessToken);
    const file = await uploadPhotoToDrive(accessToken, folderId, newFileName, bytes, mimeType);

    return json({ id: file.id, name: newFileName, webViewLink: file.webViewLink });
  },
};

const routes = [
  { method: 'GET', path: ['user'], handler: 'getUser' },
  { method: 'GET', path: ['gpx'], handler: 'getGpx' },
  { method: 'POST', path: ['gpx'], handler: 'saveGpx', write: true },
  { method: 'GET', path: ['permissions'], handler: 'getPermissions' },
  { method: 'GET', path: ['photo', '*'], handler: 'getPhoto' },
  { method: 'POST', path: ['upload-photo'], handler: 'uploadPhoto', write: true },
];

const matchRoute = (method, segments) =>
  routes.find((route) => {
    if (route.method !== method || route.path.length !== segments.length) return false;
    return route.path.every((part, i) => part === '*' || part === segments[i]);
  });

export async function onRequest({ request, env, params }) {
  const segments = params.route || [];
  if (segments.join('/') === 'logout') return json({ message: 'Déconnecté' });

  const route = matchRoute(request.method, segments);
  if (!route) return json({ error: 'Route inconnue' }, 404);

  const user = await authenticate(request, env);
  if (!user) return json({ error: 'Non authentifié', code: 'reauth' }, 401);

  try {
    const accessToken = await getServiceAccessToken(env);
    const grants = await loadPermissions(accessToken, env);
    const grant = grantFor(grants, user.email);
    if (!grant) {
      return json({ error: 'Accès non autorisé : votre compte ne figure pas dans le fichier des autorisations' }, 403);
    }
    if (route.write && !canEdit(grant)) {
      return json({ error: 'Votre compte est en lecture seule' }, 403);
    }

    const context = { user, grant, accessToken, request, fileId: segments[1] };
    return await handlers[route.handler](context);
  } catch (error) {
    if (error instanceof HttpError) {
      return json({ error: error.message }, error.status);
    }
    console.error(`Erreur sur /api/${segments.join('/')}:`, error.message);
    // Une erreur Drive (fichier introuvable, accès refusé) est une erreur de configuration du serveur, pas un 4xx du client
    if (error.status) {
      return json({ error: `Google Drive a refusé l'opération (code ${error.status}). Vérifiez les droits du compte de service.` }, 500);
    }
    return json({ error: 'Erreur côté serveur' }, 500);
  }
}
