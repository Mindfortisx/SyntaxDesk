/** 检测纯文本或原始 HTML 是否属于 Anubis / Cloudflare 等人机验证拦截提示页。 */
export function detectAntiBotChallengeText(plainText: string, rawHtml = ''): string | null {
  const lowerHtml = rawHtml.toLowerCase();
  const lowerText = plainText.toLowerCase();

  if (
    lowerHtml.includes('anubis_challenge') ||
    (lowerText.includes('anubis') &&
      (lowerText.includes('proof-of-work') ||
        lowerText.includes('hashcash') ||
        lowerText.includes('not a bot') ||
        lowerText.includes('工作量证明') ||
        lowerText.includes('无法载入所需的 javascript') ||
        lowerText.includes('jshelter') ||
        lowerText.includes('避免 ai 公司大量爬取')))
  ) {
    return 'Anubis Proof-of-Work 人机验证';
  }

  if (
    lowerHtml.includes('cf-browser-verification') ||
    lowerHtml.includes('/cdn-cgi/challenge-platform') ||
    (lowerText.includes('just a moment') && lowerText.includes('cloudflare')) ||
    (lowerText.includes('cloudflare') && lowerText.includes('请稍候'))
  ) {
    return 'Cloudflare 浏览器安全校验';
  }

  if (
    lowerText.includes('verify you are human') ||
    lowerText.includes('enable javascript and cookies to continue') ||
    lowerText.includes('checking your browser before accessing')
  ) {
    return '网站安全人机校验';
  }

  return null;
}
