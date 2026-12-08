import { HOME_API_URL } from '@/lib/api';
import { parseTransparency, type Transparency } from './transparency-parse';

export * from './transparency-parse';


/** The feed, or null while it doesn't answer. */
export async function getTransparency(): Promise<Transparency | null> {
  try {
    const r = await fetch(`${HOME_API_URL}/transparency`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) {
      await r.body?.cancel();
      return null;
    }
    return parseTransparency(await r.json());
  } catch {
    return null; // Unreachable: render without live numbers.
  }
}
