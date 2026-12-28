/** People whose Discord account name doesn't say who they are. Anyone else keeps their account name. */
const NAMES: Record<string, string> = {
  '1030632000756920371': 'Jeremy',
  '1395544789562298419': 'Alison',
  '481114650050691073': 'Tom',
  // Claudy, an agent, writes through this account too, so it isn't simply Mike.
  '1089264943511117955': "Mike's account (edgeanalytics_33)",
};

export interface MessageAuthor {
  author?: string;
  author_id?: string;
}

export function discordAuthor(accountName: string | undefined, accountId: string | undefined): MessageAuthor {
  const author = (accountId && NAMES[accountId]) || accountName?.trim();
  return { ...(author ? { author } : {}), ...(accountId ? { author_id: accountId } : {}) };
}

/** Where a message was written, so equal texts stay apart and a bare "Yes" can be placed later. */
export interface MessageOrigin {
  place?: string;
  at?: string | number;
  ref?: string;
  replyingTo?: string;
}

/** The sender and origin of a prompt the messaging gateway delivered, or nothing for a prompt typed locally. */
export function gatewayPromptOrigin(prompt: string): MessageAuthor & { origin?: MessageOrigin } {
  // Only the first tag, and only in front of the message, so quoted text can't name an author.
  const tag = prompt.match(/^[^<]*<channel\s([^>]*)>/)?.[1];
  if (!tag || !/\bsource="discord"/.test(tag)) return {};
  const messageId = tag.match(/\bmessage_id="(\d+)"/)?.[1];
  return {
    ...discordAuthor(tag.match(/\buser="([^"]*)"/)?.[1], tag.match(/\buser_id="(\d+)"/)?.[1]),
    origin: { place: 'Discord', at: tag.match(/\bts="([^"]*)"/)?.[1], ref: messageId && `message ${messageId}` },
  };
}
