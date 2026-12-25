import { encryptSecret, signToken } from '../../shared/lib.js';

const SCOPES = 'profile email https://www.googleapis.com/auth/drive';

export async function onRequest({ request, env, params }) {
  const url = new URL(request.url);
  const redirectUri = `${url.origin}/auth/google/callback`;
  const route = params.route.join('/');

  if (route === 'google') {
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES,
      access_type: 'offline',
      prompt: 'consent',
    });
    return Response.redirect(authUrl.toString(), 302);
  }

  if (route === 'google/callback') {
    const code = url.searchParams.get('code');
    if (!code || url.searchParams.get('error')) {
      return Response.redirect(`${url.origin}/?auth=failed`, 302);
    }

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenResponse.ok) {
      return Response.redirect(`${url.origin}/?auth=failed`, 302);
    }
    const { access_token, refresh_token } = await tokenResponse.json();
    if (!refresh_token) {
      return Response.redirect(`${url.origin}/?auth=failed`, 302);
    }

    const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const profile = await profileResponse.json();

    const token = await signToken(
      {
        id: profile.sub,
        email: profile.email,
        displayName: profile.name,
        rt: await encryptSecret(refresh_token, env.SESSION_SECRET),
      },
      env.SESSION_SECRET
    );
    return Response.redirect(`${url.origin}/?auth=success&token=${token}`, 302);
  }

  return new Response('Not found', { status: 404 });
}
