export const GPX_FILE_ID = '1myT98nNDyv38SuY87UQrZjgVXea167yP';
export const PARENT_FOLDER_ID = '13CQtu_ReSOaveZGdfEUGKkz3O1ZPzxOX';
export const PHOTOS_FOLDER_NAME = 'Moulins_Photos';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_TTL_SECONDS = 7 * 24 * 3600;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const body = toBase64Url(encoder.encode(JSON.stringify({ ...payload, exp })));
  const data = `${header}.${body}`;
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(data));
  return `${data}.${toBase64Url(new Uint8Array(signature))}`;
};

export const verifyToken = async (token, secret) => {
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
};

const aesKey = async (secret) =>
  crypto.subtle.importKey(
    'raw',
    await crypto.subtle.digest('SHA-256', encoder.encode(secret)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt']
  );

export const encryptSecret = async (plaintext, secret) => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), encoder.encode(plaintext));
  return toBase64Url(concatBytes([iv, new Uint8Array(cipher)]));
};

const decryptSecret = async (value, secret) => {
  const bytes = fromBase64Url(value);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await aesKey(secret), bytes.slice(12));
  return decoder.decode(plain);
};

export class ReauthRequired extends Error {}

const accessTokenCache = new Map();

export const getAccessToken = async (encryptedRefreshToken, env) => {
  const cached = accessTokenCache.get(encryptedRefreshToken);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  let refreshToken;
  try {
    refreshToken = await decryptSecret(encryptedRefreshToken, env.SESSION_SECRET);
  } catch {
    throw new ReauthRequired();
  }

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!response.ok) throw new ReauthRequired();

  const { access_token, expires_in } = await response.json();
  accessTokenCache.set(encryptedRefreshToken, { token: access_token, expiresAt: Date.now() + expires_in * 1000 });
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
