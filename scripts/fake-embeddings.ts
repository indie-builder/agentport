const PORT = Number(process.env.FAKE_EMBEDDINGS_PORT ?? 4599);
const MODEL = 'local-deterministic';
const err = (message: string, status: number) => Response.json({ error: { message } }, { status });

function embed(text: string): number[] {
  let [s, norm] = [new Bun.CryptoHasher('sha256').update(text).digest().readUInt32LE(0) || 1, 0];
  const vec = Array.from({ length: 1024 }, () => {
    s = ((s ^= s << 13), (s ^= s >>> 17), s ^ (s << 5)) >>> 0;
    const v = (s / 0xffffffff) * 2 - 1;
    norm += v * v;
    return v;
  });
  return vec.map((v) => v / Math.sqrt(norm));
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (req.method === 'GET' && pathname === '/v1/models')
      return Response.json({ object: 'list', data: [{ id: MODEL, object: 'model' }] });
    if (req.method !== 'POST' || pathname !== '/v1/embeddings') return err('not found', 404);
    const raw: unknown = await req.json().catch(() => null);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const inp = body?.input;
    const isArr = Array.isArray(inp) && inp.every((t): t is string => typeof t === 'string');
    const inputs = typeof inp === 'string' ? [inp] : isArr ? inp : null;
    if (!inputs) return err('input must be a string or an array of strings', 400);
    const tokens = inputs.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0);
    const data = inputs.map((t, index) => ({ object: 'embedding', index, embedding: embed(t) }));
    const model = typeof body?.model === 'string' ? body.model : MODEL;
    return Response.json({ object: 'list', model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } });
  },
});
console.log(`fake embeddings: http://127.0.0.1:${server.port}/v1`);
