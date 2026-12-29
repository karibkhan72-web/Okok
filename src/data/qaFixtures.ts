/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { createCaptionState, pushCaptionChunk, type CaptionEngineState } from '../lib/captions';
import type { JudgeVerdict, MomentumState, RoundConfig } from '../types';

export type QaMode =
  | null
  | 'live'
  | 'live-urgent'
  | 'post'
  | 'loading'
  | 'missing-key'
  | 'missing-key-modal'
  | 'mic-blocked';

export function readQaMode(): QaMode {
  if (typeof window === 'undefined') return null;
  const param = new URLSearchParams(window.location.search).get('qa');
  switch (param) {
    case 'live':
    case 'live-urgent':
    case 'post':
    case 'loading':
    case 'missing-key':
    case 'missing-key-modal':
    case 'mic-blocked':
      return param;
    default:
      return null;
  }
}

export const QA_ROUND_CONFIG: RoundConfig = {
  topic: 'Is cereal soup?',
  userStance: 'For',
  geminiStance: 'Against',
  voiceName: 'Fenrir',
};

export const QA_MOMENTUM: MomentumState = {
  userShare: 42,
  leader: 'GEMINI',
  reason: 'Gemini landed the iced-latte counterexample',
};

export function createQaCaptionState(): CaptionEngineState {
  const start = 1_000_000;
  let state = createCaptionState();
  state = pushCaptionChunk(state, {
    speaker: 'GEMINI',
    text: 'Oh, come on. Soup needs a broth that was cooked, not poured out of a jug.',
    nowMs: start + 12_000,
    roundStartMs: start,
  });
  state = pushCaptionChunk(state, {
    speaker: 'YOU',
    text: 'Milk is a liquid base and the cereal is the solid suspended in it, by definition that is cold soup.',
    nowMs: start + 16_000,
    roundStartMs: start,
  });
  state = pushCaptionChunk(state, {
    speaker: 'GEMINI',
    text: 'Pfff. Then an iced latte with boba is soup.',
    nowMs: start + 17_200,
    roundStartMs: start,
  });
  return state;
}

export const QA_VERDICT: JudgeVerdict = {
  winner: 'GEMINI',
  headline: 'Gemini takes it on evidence',
  ruling:
    'You opened with a tidy dictionary definition, but Gemini dismantled it by forcing you to defend iced coffee and milkshakes as soup. Your closing pivot on culinary intent came twenty seconds too late to recover the room.',
  scorecard: [
    {
      dimension: 'Logic',
      userScore: 72,
      geminiScore: 81,
      note: 'Consistent taxonomy at the start, then broke down under edge cases.',
    },
    {
      dimension: 'Evidence',
      userScore: 58,
      geminiScore: 88,
      note: 'Gemini landed three sharp counter-examples while you relied on gazpacho alone.',
    },
    {
      dimension: 'Persuasion',
      userScore: 76,
      geminiScore: 79,
      note: 'Strong crowd energy in the middle stretch before conceding the temperature point.',
    },
    {
      dimension: 'Composure',
      userScore: 84,
      geminiScore: 77,
      note: 'Held the floor calmly through two rapid interruptions without raising pace.',
    },
  ],
  spiciestExchange: {
    startSec: 42,
    endSec: 47,
    userQuote: 'Milk is a liquid base and the cereal is the solid, that is literally soup.',
    geminiQuote: 'Then a latte with foam is soup, and every coffee shop is a bistro.',
    caption: 'The taxonomy trap that swung the Evidence axis.',
  },
  cracks: [
    {
      timestampSec: 32,
      moment: 'You conceded that soup requires culinary preparation, which undercut pouring milk straight from a carton.',
      counter: 'Define preparation by deliberate combination at the table, the same way dressed cold broths are finished to order.',
    },
    {
      timestampSec: 47,
      moment: 'You laughed off the latte comparison instead of drawing a hard line between beverages and spoon-eaten bowls.',
      counter: 'Anchor on utensil and meal structure: soup is eaten with a spoon from a bowl where solids carry the bite.',
    },
    {
      timestampSec: 74,
      moment: 'You repeated the gazpacho example a second time when pressed for a sweet cold soup precedent.',
      counter: 'Cite chilled fruit soups like Scandinavian cherry soup or Hungarian sour cherry soup to close the sweet-vs-savory loophole.',
    },
  ],
  talkingPoints: [
    'Lead with utensil, vessel, and solid-to-liquid ratio instead of a broad "liquid plus solid" rule that invites beverage traps.',
    'Pre-empt the temperature objection in your opening ten seconds by pairing gazpacho with chilled fruit soups.',
    'Reframe milk as a fortified emulsion rather than plain water so the broth comparison holds up under cross-examination.',
    'Close by shifting the burden of proof: ask your opponent for a single definition of soup that excludes cereal without excluding stew or borscht.',
  ],
};
