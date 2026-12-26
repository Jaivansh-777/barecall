import { demoLogin } from '../server/demo-login.js';

export function GET(request) {
  const { DEMO, BARECALL_SECRET } = process.env;
  if (DEMO !== '1') return Response.json({ error: 'Demo login is off. Set DEMO=1 to turn it on.' }, { status: 404 });
  if (!BARECALL_SECRET) return Response.json({ error: 'Set BARECALL_SECRET in the Vercel project settings.' }, { status: 503 });
  const [status, body] = demoLogin(new URL(request.url).searchParams.get('name'), BARECALL_SECRET);
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
