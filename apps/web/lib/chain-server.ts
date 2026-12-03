import { cookies } from 'next/headers';
import { CHAIN_COOKIE, chainOf, type WebChain } from './chain';

/** The chain this request shows (the visitor's cookie; middleware.ts also sets it from ?chain=). */
export async function chainFromCookies(): Promise<WebChain> {
  return chainOf((await cookies()).get(CHAIN_COOKIE)?.value);
}
