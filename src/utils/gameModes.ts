// OpenDota game_mode ids (dotaconstants game_mode.json).
export const GAME_MODE_NAMES: Record<number, string> = {
  0: 'Unknown', 1: 'All Pick', 2: 'Captains Mode', 3: 'Random Draft',
  4: 'Single Draft', 5: 'All Random', 6: 'Intro', 7: 'Diretide',
  8: 'Reverse Captains Mode', 9: 'Greeviling', 10: 'Tutorial', 11: 'Mid Only',
  12: 'Least Played', 13: 'Limited Heroes', 14: 'Compendium', 15: 'Custom Game',
  16: 'Captains Draft', 17: 'Balanced Draft', 18: 'Ability Draft', 19: 'Event',
  20: 'All Random Deathmatch', 21: '1v1 Mid', 22: 'All Draft', 23: 'Turbo',
  24: 'Mutation', 25: 'Coaches Challenge',
};

export const EVENT_GAME_MODE = 19;

export function gameModeName(mode: unknown): string {
  const n = Number(mode);
  return GAME_MODE_NAMES[n] || `Mode ${mode ?? '?'}`;
}

// Seasonal event games (game_mode 19) are PvE: the party all sits on Radiant
// against bots, kills/assists are never recorded, the "Dire" score is just the
// party's deaths, and OpenDota never parses them. They need their own wording
// and must stay out of streaks and stats.
export function isEventMatch(match: any): boolean {
  return Number(match?.game_mode ?? match?.gameMode) === EVENT_GAME_MODE;
}
