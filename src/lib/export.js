/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Filename slugging, clock formatting, and Markdown export utilities.

/**
 * Formats non-negative seconds as M:SS (tabular display).
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatClock(totalSeconds) {
  const num = Number(totalSeconds);
  if (!Number.isFinite(num) || num <= 0) return '0:00';
  const clamped = num < 1 ? 1 : Math.floor(num);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Produces a clean lowercase ASCII filename slug from a debate topic.
 * @param {string} topic
 * @returns {string}
 */
export function slugifyTopic(topic) {
  const slug = String(topic ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'round';
}

/** @param {string} topic */
export function verdictCardFilename(topic) {
  return `hot-seat-verdict-${slugifyTopic(topic)}.png`;
}

/**
 * @param {string} topic
 * @param {'mp4' | 'webm'} [ext]
 */
export function verdictVideoFilename(topic, ext = 'mp4') {
  return `hot-seat-highlight-${slugifyTopic(topic)}.${ext}`;
}

/** @param {string} topic */
export function audioClipFilename(topic) {
  return `hot-seat-clip-${slugifyTopic(topic)}.wav`;
}

/** @param {string} topic */
export function notesFilename(topic) {
  return `hot-seat-notes-${slugifyTopic(topic)}.md`;
}

/** @param {string} topic */
export function scorecardPdfFilename(topic) {
  return `hot-seat-report-${slugifyTopic(topic)}.pdf`;
}

/**
 * Computes the final scorecard seam ratio (0.15 to 0.85) representing the
 * user's share of total points across the 4 dimensions.
 * @param {Array<{ userScore: number; geminiScore: number }>} scorecard
 * @returns {number}
 */
export function computeScorecardSeam(scorecard) {
  if (!Array.isArray(scorecard) || scorecard.length === 0) return 0.5;
  let userTotal = 0;
  let geminiTotal = 0;
  for (const row of scorecard) {
    userTotal += Math.max(0, Number(row.userScore) || 0);
    geminiTotal += Math.max(0, Number(row.geminiScore) || 0);
  }
  const sum = userTotal + geminiTotal;
  if (sum <= 0) return 0.5;
  return Math.max(0.15, Math.min(0.85, userTotal / sum));
}

/**
 * Formats the verdict and coaching notes as clean Markdown without em-dashes.
 * @param {{
 *   winner: 'USER' | 'GEMINI' | 'DRAW';
 *   headline: string;
 *   ruling: string;
 *   scorecard: Array<{ dimension: string; userScore: number; geminiScore: number; note: string }>;
 *   cracks: Array<{ timestampSec: number; moment: string; counter: string }>;
 *   spiciestExchange: { startSec: number; endSec: number; userQuote: string; geminiQuote: string; caption: string };
 *   talkingPoints: string[];
 * }} verdict
 * @param {{ topic: string; userStance: string; geminiStance: string }} meta
 * @returns {string}
 */
export function formatVerdictMarkdown(verdict, meta) {
  const winnerLabel =
    verdict.winner === 'USER'
      ? 'You win'
      : verdict.winner === 'GEMINI'
        ? 'Gemini wins'
        : 'Draw';

  const lines = [
    `# The Hot Seat: ${meta.topic}`,
    '',
    `**Result:** ${winnerLabel} (${verdict.headline})`,
    `**Corners:** You (${meta.userStance}) vs. Gemini (${meta.geminiStance})`,
    '',
    verdict.ruling,
    '',
    '## Scorecard',
    '',
    '| Dimension | You | Gemini | Note |',
    '| --- | ---: | ---: | --- |',
    ...verdict.scorecard.map(
      (row) => `| ${row.dimension} | ${row.userScore} | ${row.geminiScore} | ${row.note} |`,
    ),
    '',
    '## Spiciest exchange',
    '',
    `> "${verdict.spiciestExchange.userQuote}" (You, ${formatClock(verdict.spiciestExchange.startSec)})`,
    '',
    `> "${verdict.spiciestExchange.geminiQuote}" (Gemini, ${formatClock(verdict.spiciestExchange.endSec)})`,
    '',
    '## Where your argument cracked',
    '',
    ...(verdict.cracks.length > 0
      ? verdict.cracks.map(
          (crack) => `- **${formatClock(crack.timestampSec)}** ${crack.moment} Counter: ${crack.counter}`,
        )
      : ['- No major cracks recorded in this round.']),
    '',
    '## Battle-tested talking points',
    '',
    ...(verdict.talkingPoints.length > 0
      ? verdict.talkingPoints.map((pt) => `- ${pt}`)
      : ['- Add more spoken exchanges to generate talking points.']),
    '',
  ];

  return lines.join('\n');
}
