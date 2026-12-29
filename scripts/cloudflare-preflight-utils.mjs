export function buildCloudflareCredentialPairs(env = process.env) {
  const slots = [
    { slot: 'CLOUDFLARE_API_TOKEN', accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN },
    { slot: 'CLOUDFLARE_API_TOKEN1', accountId: env.CLOUDFLARE_ACCOUNT_ID1, token: env.CLOUDFLARE_API_TOKEN1 },
    { slot: 'CLOUDFLARE_API_TOKEN2', accountId: env.CLOUDFLARE_ACCOUNT_ID2, token: env.CLOUDFLARE_API_TOKEN2 },
  ].map(item => ({
    slot: item.slot,
    accountId: String(item.accountId || '').trim(),
    token: String(item.token || '').trim(),
  }));
  const seen = new Set();
  return slots.filter(item => {
    if (!item.accountId || !item.token) return false;
    const pair = item.accountId + '\\0' + item.token;
    if (seen.has(pair)) return false;
    seen.add(pair);
    return true;
  });
}

export function unpairedCloudflareTokenSlots(env = process.env) {
  return [
    { slot: 'CLOUDFLARE_API_TOKEN', accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN },
    { slot: 'CLOUDFLARE_API_TOKEN1', accountId: env.CLOUDFLARE_ACCOUNT_ID1, token: env.CLOUDFLARE_API_TOKEN1 },
    { slot: 'CLOUDFLARE_API_TOKEN2', accountId: env.CLOUDFLARE_ACCOUNT_ID2, token: env.CLOUDFLARE_API_TOKEN2 },
  ].filter(item => String(item.token || '').trim() && !String(item.accountId || '').trim()).map(item => item.slot);
}

export function shouldRotateCloudflareToken(detail) {
  const match = String(detail || '').match(/(?:HTTP_|status=)(401|403|402|429)\\b/i);
  return Boolean(match);
}
