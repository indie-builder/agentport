import { fail, readCappedText } from '@agentport/core';

const MARKET_MAX_BYTES = 20 * 1024 * 1024;

export async function fetchMarketText(
  url: string,
  options: {
    accept: string;
    timeoutMs: number;
    exceededMessage: string;
    onResponse?: (response: Response) => Promise<void> | void;
  },
): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'agentport-market/1.0', accept: options.accept },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  await options.onResponse?.(response);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`skills.sh responded ${response.status}`);
  }
  return readCappedText(response, MARKET_MAX_BYTES, 'market', {
    onExceeded: () => fail('INVALID_INPUT', options.exceededMessage),
    checkContentLength: false,
  });
}
