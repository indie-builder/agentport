const PORT = Number(process.env.FAKE_EMBEDDINGS_PORT ?? 4599);
const MODEL = 'local-deterministic';

function embed(text) {
  let state = new Bun.CryptoHasher('sha256').update(text).digest().readUInt32LE(0) || 1;
  const vec = [];
  let norm = 0;
  for (let i = 0; i < 1024; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state = (state ^ (state << 5)) >>> 0;
    const v = (state / 0xffffffff) * 2 - 1;
    vec.push(v);
    norm += v * v;
  }
  const scale = 1 / Math.sqrt(norm);
  return vec.map((v) => v * scale);
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (req.method === 'GET' && pathname === '/v1/models')
      return Response.json({ object: 'list', data: [{ id: MODEL, object: 'model' }] });
    if (req.method !== 'POST' || pathname !== '/v1/embeddings')
      return Response.json({ error: { message: 'not found' } }, { status: 404 });
    const body = await req.json().catch(() => null),
      input = body?.input;
    const inputs =
      typeof input === 'string'
        ? [input]
        : Array.isArray(input) && input.every((t) => typeof t === 'string')
          ? input
          : null;
    if (!inputs)
      return Response.json(
        { error: { message: 'input must be a string or an array of strings' } },
        { status: 400 },
      );
    const tokens = inputs.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0);
    return Response.json({
      object: 'list',
      model: typeof body?.model === 'string' ? body.model : MODEL,
      data: inputs.map((t, index) => ({ object: 'embedding', index, embedding: embed(t) })),
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    });
  },
});

console.log(`fake embeddings: http://127.0.0.1:${server.port}/v1`);
