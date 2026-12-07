/**
 * Token names and symbols come straight from contracts, and launchpad metadata is user-written: some contain NUL
 * characters (0x00), which Postgres text refuses ("invalid byte sequence for encoding UTF8: 0x00"). One such token
 * stalled Elysium's poller on its block for hours (7 Dec 2026). Strip them before storing any chain-sourced text.
 */
export const dbText = (s: string) => s.replace(/\u0000/g, '');
