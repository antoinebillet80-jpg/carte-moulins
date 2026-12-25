import {
  GPX_FILE_ID,
  ReauthRequired,
  driveRequest,
  findOrCreatePhotosFolder,
  getAccessToken,
  json,
  uploadPhotoToDrive,
  verifyToken,
} from '../../shared/lib.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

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

  async saveGpx({ accessToken, request }) {
    const { gpx } = await request.json();
    await driveRequest(accessToken, `${DRIVE_UPLOAD}/files/${GPX_FILE_ID}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/gpx+xml' },
      body: gpx,
    });
    return json({ id: GPX_FILE_ID, message: 'Fichier mis à jour' });
  },

  async getPermissions({ accessToken, user }) {
    const response = await driveRequest(accessToken, `${DRIVE_API}/files/${GPX_FILE_ID}?fields=permissions`);
    const { permissions = [] } = await response.json();
    const mine = permissions.find((p) => p.emailAddress === user.email);
    const canEdit = Boolean(mine && (mine.role === 'owner' || mine.role === 'editor'));
    return json({ canEdit });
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

  async uploadPhoto({ accessToken, request }) {
    const { mouleName, photoData, fileName } = await request.json();
    if (!mouleName || !photoData || !fileName) {
      return json({ error: 'Données manquantes' }, 400);
    }

    const extension = fileName.split('.').pop();
    const newFileName = `moulin_${sanitizeName(mouleName)}_${timestamp()}.${extension}`;
    const base64Data = photoData.includes(',') ? photoData.split(',')[1] : photoData;
    const folderId = await findOrCreatePhotosFolder(accessToken);
    const file = await uploadPhotoToDrive(accessToken, folderId, newFileName, base64Data, extension);

    return json({ id: file.id, name: newFileName, webViewLink: file.webViewLink });
  },
};

const routes = [
  { method: 'GET', path: ['user'], handler: 'getUser' },
  { method: 'GET', path: ['gpx'], handler: 'getGpx' },
  { method: 'POST', path: ['gpx'], handler: 'saveGpx' },
  { method: 'GET', path: ['permissions'], handler: 'getPermissions' },
  { method: 'GET', path: ['photo', '*'], handler: 'getPhoto' },
  { method: 'POST', path: ['upload-photo'], handler: 'uploadPhoto' },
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
    const accessToken = await getAccessToken(user.rt, env);
    const context = { user, accessToken, request, fileId: segments[1] };
    return await handlers[route.handler](context);
  } catch (error) {
    if (error instanceof ReauthRequired) {
      return json({ error: 'Session expirée', code: 'reauth' }, 401);
    }
    console.error(`Erreur sur /api/${segments.join('/')}:`, error.message);
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    return json({ error: 'Erreur côté serveur' }, status);
  }
}
