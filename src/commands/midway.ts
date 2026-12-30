import fs from 'fs';
import { Message, EmbedBuilder } from 'discord.js';
import { UserDataService } from '../services/userDataService';
import { logger } from '../services/loggerService';
import { opendotaClient } from '../services/apiClient';
import { dotaDataService } from '../services/dotaDataService';
import { safeTyping } from '../utils/channelHelpers';
import { resolveTarget, splitVsArgs, Target } from './compare';
import { winRateText } from './turboPairings';

/**
 * `+midway` — Midway of Madness (the 2026 Dark Carnival event) player stats, alone or side by side.
 * Same numbers as https://midway-guide.vercel.app/players: every event run comes from OpenDota's
 * match list with significant=0 (Stratz misses many event matches), and the hero-adjusted win rate
 * uses the site's per-hero win rates since the last patch.
 */
const EVENT_START = 1796256000; // 2026-12-03 00:00 UTC; the event went live 3 Dec 00:25 UTC
const SITE = 'https://midway-guide.vercel.app';
const FIELDS = ['hero_id', 'start_time', 'duration', 'lobby_type', 'kills', 'deaths', 'last_hits', 'gold_per_min', 'xp_per_min'];

interface Run { id: number; t: number; dur: number; win: boolean; hero: number; d: number; lh: number; gpm: number; xpm: number }
interface HeroRates { avg: number; from: number; minDur: number; wr: Record<string, number | null> }

let heroRatesCache: { at: number; data: HeroRates | null } | null = null;
async function heroRates(): Promise<HeroRates | null> {
    if (heroRatesCache && Date.now() - heroRatesCache.at < 6 * 3600_000) return heroRatesCache.data;
    let data: HeroRates | null = null;
    try {
        const res = await fetch(`${SITE}/hero-wr.json`, { signal: AbortSignal.timeout(8000) });
        if (res.ok) data = await res.json() as HeroRates;
    } catch (error) {
        logger.warn('midway: hero rates unavailable', error);
    }
    // On a failure keep the last good rates and try again in 5 minutes, not 6 hours.
    if (data) heroRatesCache = { at: Date.now(), data };
    else heroRatesCache = { at: Date.now() - 6 * 3600_000 + 5 * 60_000, data: heroRatesCache?.data ?? null };
    return heroRatesCache.data;
}

interface PlayerRuns { name?: string; runs: Run[]; at: number; stale?: boolean }

// Each player's last good run list, kept on disk: OpenDota's match list fails for minutes to hours at a time.
const SAVE_FILE = 'midwayRuns.json';
const SAVED_WAIT_MS = 12_000; // with a saved list to fall back on, don't sit through OpenDota's slow retries
let saved: Record<string, PlayerRuns> | null = null;
function savedRuns(): Record<string, PlayerRuns> {
    if (saved) return saved;
    try {
        saved = fs.existsSync(SAVE_FILE) ? JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')) : {};
    } catch (error) {
        logger.warn('midway: saved runs unreadable, starting fresh', error);
        saved = {};
    }
    return saved!;
}

async function fetchAndSave(steamId: string): Promise<PlayerRuns> {
    const fresh: PlayerRuns = { ...await fetchRuns(steamId), at: Date.now() };
    const all = savedRuns();
    fresh.name ??= all[steamId]?.name;
    all[steamId] = fresh;
    try {
        fs.writeFileSync(`${SAVE_FILE}.tmp`, JSON.stringify(all));
        fs.renameSync(`${SAVE_FILE}.tmp`, SAVE_FILE);
    } catch (error) {
        logger.warn('midway: could not save runs', error);
    }
    return fresh;
}

/** Fresh runs from OpenDota, or the last saved ones (marked stale) when it fails or is too slow. */
async function eventRuns(steamId: string): Promise<PlayerRuns> {
    const old = savedRuns()[steamId];
    const live = fetchAndSave(steamId);
    if (!old) return live;
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), SAVED_WAIT_MS); });
    const fresh = await Promise.race([live.catch(() => null), tooSlow]);
    clearTimeout(timer);
    return fresh ?? { ...old, stale: true };
}

async function fetchRuns(steamId: string): Promise<{ name?: string; runs: Run[] }> {
    const days = Math.ceil((Date.now() / 1000 - EVENT_START) / 86400) + 1;
    const qs = `significant=0&game_mode=19&date=${days}&` + FIELDS.map(f => `project=${f}`).join('&');
    const [profile, matches] = await Promise.all([
        opendotaClient.get<any>(`/players/${steamId}`).catch(() => null), // only used for the name
        opendotaClient.get<any[]>(`/players/${steamId}/matches?${qs}`),
    ]);
    const runs = (matches.data || [])
        .filter((m: any) => m.game_mode === 19 && m.lobby_type === 12 && (m.start_time || 0) >= EVENT_START)
        // Lobbies that never started (no hero picked, 0 s long) aren't runs: they'd add a fake hero and a fake loss.
        .filter((m: any) => m.hero_id && m.duration !== 0)
        .map((m: any): Run => ({
            id: m.match_id, t: m.start_time, dur: m.duration || 0, win: Boolean(m.radiant_win) === (m.player_slot < 128),
            hero: m.hero_id, d: m.deaths || 0, lh: m.last_hits || 0, gpm: m.gold_per_min || 0, xpm: m.xp_per_min || 0,
        }))
        .sort((x: Run, y: Run) => y.t - x.t);
    return { name: profile?.data?.profile?.personaname, runs };
}

interface Summary {
    name: string; steamId: string; runs: Run[]; n: number; wins: number;
    skill: number | null; skillN: number; form: number | null; bestStreak: number;
    heroesPlayed: number; heroesWon: number; quickLosses: number; hours: number; staleAt: number | null;
    top: { hero: number; n: number; w: number }[];
}

function summarize(target: Target, { name, runs, at, stale }: PlayerRuns, rates: HeroRates | null): Summary {
    const n = runs.length;
    const wins = runs.filter(r => r.win).length;
    // What an average player wins with the same heroes since the last patch: the gap is skill (and luck), not hero choice.
    let skill: number | null = null;
    let skillN = -1; // -1: the site's hero averages couldn't be loaded
    if (rates) {
        const recent = runs.filter(r => r.t >= rates.from && r.dur >= rates.minDur);
        skillN = recent.length;
        if (skillN >= 5) {
            const expected = recent.reduce((s, r) => s + (rates.wr[r.hero] ?? rates.avg), 0) / skillN;
            skill = recent.filter(r => r.win).length / skillN - expected;
        }
    }
    let streak = 0, bestStreak = 0;
    for (const r of [...runs].reverse()) { streak = r.win ? streak + 1 : 0; bestStreak = Math.max(bestStreak, streak); }
    const byHero = new Map<number, { hero: number; n: number; w: number }>();
    for (const r of runs) {
        const h = byHero.get(r.hero) ?? { hero: r.hero, n: 0, w: 0 };
        h.n++; if (r.win) h.w++;
        byHero.set(r.hero, h);
    }
    return {
        name: name || target.name, steamId: target.steamId, runs, n, wins, skill, skillN,
        form: n >= 30 ? runs.slice(0, 20).filter(r => r.win).length / 20 : null,
        bestStreak,
        heroesPlayed: byHero.size,
        heroesWon: [...byHero.values()].filter(h => h.w > 0).length,
        quickLosses: runs.filter(r => !r.win && r.dur > 0 && r.dur < 600).length,
        staleAt: stale ? at : null,
        hours: runs.reduce((s, r) => s + r.dur, 0) / 3600,
        top: [...byHero.values()].sort((x, y) => y.n - x.n || y.w - x.w).slice(0, 3),
    };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}`;
const avg = (runs: Run[], f: (r: Run) => number) => runs.length ? runs.reduce((s, r) => s + f(r), 0) / runs.length : 0;
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

async function sideValue(s: Summary): Promise<string> {
    const asOf = s.staleAt ? `🕒 OpenDota is down: saved runs from <t:${Math.floor(s.staleAt / 1000)}:R>` : null;
    if (!s.n) return (asOf ? `${asOf}\n` : '') + '_No Midway runs found._\nIf they have played, their OpenDota profile may be private ("Expose Public Match Data" off in Dota settings).';
    const heroes = await Promise.all(s.top.map(async h => `**${await dotaDataService.getHeroName(h.hero)}** ${h.n} runs · ${h.w}W`));
    const L = s.runs;
    return [
        asOf,
        `🎪 ${winRateText(s.wins, s.n)} · ${s.wins}W–${s.n - s.wins}L in **${s.n}** runs`,
        s.skill !== null ? `🎯 **${pts(s.skill)} pts** vs their heroes' usual (${s.skillN} runs since the patch)`
            : s.skillN >= 0 ? '🎯 vs heroes\' usual: needs 5+ runs since the patch' : null,
        s.form !== null ? `📈 Last 20 runs: **${pct(s.form)}**` : null,
        `🔥 Best win streak **${s.bestStreak}**`,
        `☠️ ${avg(L, r => r.d).toFixed(1)} deaths per run (${avg(L.filter(r => r.win), r => r.d).toFixed(1)} in wins)`,
        `💰 ${Math.round(avg(L, r => r.gpm))} GPM · ${Math.round(avg(L, r => r.xpm))} XPM · ${Math.round(avg(L, r => r.lh))} last hits`,
        `⏱️ ${mmss(avg(L, r => r.dur))} per run · ${s.hours.toFixed(1)} h total`,
        `🦸 Won with ${s.heroesWon} of ${s.heroesPlayed} heroes played`,
        // No win is anywhere near this short, so this only drops losses: a side note, never the main win rate.
        s.quickLosses ? `💀 ${s.quickLosses} ${s.quickLosses === 1 ? 'run' : 'runs'} lost in the first 10 min`
            + (s.n > s.quickLosses ? ` (**${pct(s.wins / (s.n - s.quickLosses))}** wins without ${s.quickLosses === 1 ? 'it' : 'them'})` : '') : null,
        '',
        ...heroes,
    ].filter(x => x !== null).join('\n');
}

/** Who wins more than their heroes would suggest, and whether the gap is bigger than luck. */
function verdict(a: Summary, b: Summary): string {
    if (a.skillN < 0) return 'No call: hero averages couldn\'t be loaded from the Midway guide just now. Raw win rates depend a lot on hero picks.';
    if (a.skill === null || b.skill === null) {
        const missing = [a.skill === null ? a.name : null, b.skill === null ? b.name : null].filter(Boolean).join(' and ');
        return `No call yet: **${missing}** needs 5+ runs since the last patch. Raw win rates depend a lot on hero picks.`;
    }
    const gap = a.skill - b.skill;
    const luck = 1.96 * Math.sqrt(0.25 / a.skillN + 0.25 / b.skillN);
    const [hi, lo] = gap >= 0 ? [a, b] : [b, a];
    const lead = Math.abs(gap * 100).toFixed(1);
    const need = Math.ceil(luck * 100);
    const fewest = a.skillN <= b.skillN ? a : b;
    const how = `_Counts how far each player's win rate is above the average player's on the same heroes: ${a.name} ${pts(a.skill)}, ${b.name} ${pts(b.skill)}._`;
    if (Math.abs(gap) <= luck) {
        return `**Too close to call.** ${hi.name} is ahead by ${lead}, but that could be luck: ${fewest.name} has ${fewest.skillN} runs since the patch, so it takes a gap of about ${need} to be sure.\n${how}`;
    }
    return `**${hi.name} is doing better than ${lo.name}.** The lead is ${lead}, and luck alone rarely makes a gap over ${need}.\n${how}`;
}

export async function midway(message: Message, args: string[], userDataService: UserDataService) {
    const self = `<@${message.author.id}>`;
    const queries = args.length ? splitVsArgs(args) : [self] as [string];
    if (!queries) {
        return message.reply('Midway of Madness stats: `+midway` (you), `+midway @player`, `+midway @p1 @p2`, or `+midway name1 vs name2`.');
    }
    // A lone @player is compared with whoever asked, if they're registered; otherwise it's just that player's card.
    let pair: string[] = queries;
    if (queries.length === 1 && queries[0] !== self && userDataService.getUserByDiscordId(message.author.id)) pair = [self, queries[0]];
    const targets = await Promise.all(pair.map(q => resolveTarget(message, q, userDataService)));
    const missingAt = targets.findIndex(t => !t);
    if (missingAt >= 0) {
        const who = pair[missingAt] === self ? 'You aren\'t' : `\`${pair[missingAt]}\` isn't`;
        return message.reply(`${who} registered yet. Use a @mention of a registered player, a Steam id, or a tracked name.`);
    }
    if (targets.length === 2 && targets[0]!.steamId === targets[1]!.steamId) return message.reply('That\'s the same player twice.');

    try {
        safeTyping(message.channel);
        const [rates, ...raw] = await Promise.all([heroRates(), ...targets.map(t => eventRuns(t!.steamId))]);
        const sides = raw.map((r, i) => summarize(targets[i]!, r, rates));
        const link = `${SITE}/players?a=${sides[0].steamId}${sides[1] ? `&b=${sides[1].steamId}` : ''}`;
        const embed = new EmbedBuilder().setColor('#c2410c').setTimestamp()
            .setFooter({ text: 'Midway of Madness · all difficulties mixed (public data has no difficulty) · OpenDota' });

        if (sides.length === 1) {
            const s = sides[0];
            embed.setTitle(`🎪 ${s.name} in Midway of Madness`).setURL(link).setDescription(await sideValue(s));
        } else {
            const [a, b] = sides;
            const mine = new Set(a.runs.map(r => r.id));
            const together = b.runs.filter(r => mine.has(r.id));
            const tw = together.filter(r => r.win).length;
            embed.setTitle(`🎪 ${a.name} vs ${b.name} · Midway of Madness`).setURL(link)
                .setDescription(verdict(a, b))
                .addFields(
                    { name: `👤 ${a.name}`, value: await sideValue(a), inline: true },
                    { name: `👤 ${b.name}`, value: await sideValue(b), inline: true },
                    {
                        name: '🤝 Runs together',
                        value: together.length
                            ? `${winRateText(tw, together.length)} · ${tw}W–${together.length - tw}L in ${together.length} runs`
                            + (rates ? ` (everyone: ${pct(rates.avg)})` : '')
                            : 'None yet.',
                        inline: false,
                    },
                );
        }
        await message.reply({ embeds: [embed] });
    } catch (error) {
        logger.error('Error in midway command:', error);
        await message.reply('Couldn\'t load Midway runs from OpenDota just now. Try again in a minute.');
    }
}
