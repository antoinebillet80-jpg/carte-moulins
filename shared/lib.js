import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const GPX_FILE_ID = '1myT98nNDyv38SuY87UQrZjgVXea167yP';
export const PARENT_FOLDER_ID = '13CQtu_ReSOaveZGdfEUGKkz3O1ZPzxOX';
export const PHOTOS_FOLDER_NAME = 'Moulins_Photos';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const SESSION_TTL_SECONDS = 7 * 24 * 3600;
const PERMISSIONS_TTL_MS = 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const toBase64Url = (bytes) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (value) => {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};

const hmacKey = (secret) =>
  crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export const signToken = async (payload, secret) => {
  const header = toBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const body = toBase64Url(encoder.encode(JSON.stringify({ ...payload, exp })));
  const data = `${header}.${body}`;
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(data));
  return `${data}.${toBase64Url(new Uint8Array(signature))}`;
};

export const verifyToken = async (token, secret) => {
  try {
    const [header, body, signature] = (token || '').split('.');
    if (!header || !body || !signature) return null;
    const valid = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(secret),
      fromBase64Url(signature),
      encoder.encode(`${header}.${body}`)
    );
    if (!valid) return null;
    const payload = JSON.parse(decoder.decode(fromBase64Url(body)));
    if (payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    // Jeton malformé : on traite comme une session invalide (401, reconnexion)
    return null;
  }
};

const pemToDer = (pem) => {
  const base64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

let serviceToken = null;

export const getServiceAccessToken = async (env) => {
  if (serviceToken && serviceToken.expiresAt > Date.now() + 60_000) return serviceToken.token;

  const key = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_KEY);
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = toBase64Url(
    encoder.encode(JSON.stringify({ iss: key.client_email, scope: DRIVE_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))
  );
  const unsigned = `${header}.${claims}`;
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(key.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(unsigned));

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${toBase64Url(new Uint8Array(signature))}`,
    }),
  });
  if (!response.ok) throw new Error(`Jeton du compte de service refusé (${response.status})`);

  const { access_token, expires_in } = await response.json();
  serviceToken = { token: access_token, expiresAt: Date.now() + expires_in * 1000 };
  return access_token;
};

export const driveRequest = async (accessToken, url, init = {}) => {
  const response = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    const error = new Error(`Google Drive ${response.status}: ${await response.text()}`);
    error.status = response.status;
    throw error;
  }
  return response;
};

const parseCsvLine = (line) => {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      cells.push(cell);
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
};

const parsePermissions = (csv) => {
  const grants = new Map();
  for (const line of csv.split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [email = '', departments = ''] = parseCsvLine(line);
    if (!email) continue;
    const entries = departments.split(/[\s;,]+/).filter(Boolean);
    grants.set(email.toLowerCase(), {
      all: entries.includes('*'),
      departments: new Set(entries.filter((entry) => entry !== '*')),
    });
  }
  return grants;
};

let permissionsCache = null;

export const loadPermissions = async (accessToken, env) => {
  if (permissionsCache && permissionsCache.expiresAt > Date.now()) return permissionsCache.grants;
  const params = new URLSearchParams({ mimeType: 'text/csv' });
  const response = await driveRequest(accessToken, `${DRIVE_API}/files/${env.PERMISSIONS_SHEET_ID}/export?${params}`);
  const grants = parsePermissions(await response.text());
  permissionsCache = { grants, expiresAt: Date.now() + PERMISSIONS_TTL_MS };
  return grants;
};

export const grantFor = (grants, email) => grants.get(String(email).toLowerCase()) ?? null;

export const canEdit = (grant) => Boolean(grant && (grant.all || grant.departments.size > 0));

export const departmentOf = async (lat, lon) => {
  const params = new URLSearchParams({ lat: String(lat), lon: String(lon), fields: 'departement', format: 'json' });
  const response = await fetch(`https://geo.api.gouv.fr/communes?${params}`);
  if (!response.ok) throw new Error(`geo.api.gouv.fr ${response.status}`);
  const communes = await response.json();
  return communes[0]?.departement?.code ?? null;
};

export const assertCanEditAt = async (grant, lat, lon, name = 'ce moulin') => {
  if (grant.all) return;
  const department = await departmentOf(lat, lon);
  if (!department || !grant.departments.has(department)) {
    throw new HttpError(
      403,
      `Modification refusée : « ${name} » se trouve hors de vos départements (dép. ${department ?? 'inconnu'})`
    );
  }
};

const gpxParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  isArray: (name) => name === 'wpt' || name === 'photo',
});

const textOf = (value) => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return String(value['#text'] ?? '');
  return String(value);
};

const keyOf = (point) =>
  JSON.stringify([point.lat, point.lon, point.name, point.desc, point.photos.map((p) => [p.id, p.name])]);

export const parseWaypoints = (xml) => {
  if (XMLValidator.validate(xml) !== true) throw new HttpError(400, 'GPX invalide');
  const document = gpxParser.parse(xml);
  return (document.gpx?.wpt ?? []).map((wpt) => {
    const lat = Number(wpt['@_lat']);
    const lon = Number(wpt['@_lon']);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new HttpError(400, 'Coordonnées invalides');
    }
    return {
      lat,
      lon,
      name: textOf(wpt.name),
      desc: textOf(wpt.desc),
      photos: (wpt.photos?.photo ?? []).map((photo) => ({ id: String(photo['@_id'] ?? ''), name: textOf(photo) })),
    };
  });
};

const minus = (list, other) => {
  const counts = new Map();
  for (const point of other) counts.set(keyOf(point), (counts.get(keyOf(point)) ?? 0) + 1);
  return list.filter((point) => {
    const key = keyOf(point);
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      counts.set(key, count - 1);
      return false;
    }
    return true;
  });
};

export const diffWaypoints = (before, after) => ({
  removed: minus(before, after),
  added: minus(after, before),
});

export const findOrCreatePhotosFolder = async (accessToken) => {
  const query = `name='${PHOTOS_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and '${PARENT_FOLDER_ID}' in parents and trashed=false`;
  const search = new URLSearchParams({ q: query, spaces: 'drive', fields: 'files(id,name)', pageSize: '1' });
  const found = await (await driveRequest(accessToken, `${DRIVE_API}/files?${search}`)).json();
  if (found.files && found.files.length > 0) return found.files[0].id;

  const created = await driveRequest(accessToken, `${DRIVE_API}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: PHOTOS_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [PARENT_FOLDER_ID],
    }),
  });
  return (await created.json()).id;
};

const concatBytes = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
};

const mimeTypeFor = (extension) => {
  const map = { png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic' };
  return map[extension.toLowerCase()] || 'image/jpeg';
};

export const uploadPhotoToDrive = async (accessToken, folderId, fileName, base64Data, extension) => {
  const boundary = `moulins${crypto.randomUUID()}`;
  const mimeType = mimeTypeFor(extension);
  const metadata = JSON.stringify({ name: fileName, parents: [folderId] });
  const body = concatBytes([
    encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    Uint8Array.from(atob(base64Data), (char) => char.charCodeAt(0)),
    encoder.encode(`\r\n--${boundary}--`),
  ]);
  const response = await driveRequest(accessToken, `${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,name,webViewLink`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  return response.json();
};

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
