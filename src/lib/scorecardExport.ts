/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
// Client-side Canvas PNG summary card renderer & zero-dependency multi-page PDF 1.4 builder.
import {
  computeScorecardSeam,
  formatClock,
  scorecardPdfFilename,
  verdictCardFilename,
} from './export';
import { getJudgeModelLabel } from './prompts';
import { ensureVerdictFontsLoaded } from './verdictCard';
import type { JudgeVerdict, RoundConfig, TranscriptLine } from '../types';

export interface ScorecardExportInput {
  verdict: JudgeVerdict;
  config: RoundConfig;
  durationSec?: number;
  createdAtMs?: number;
  transcript?: TranscriptLine[];
}

const PALETTE = {
  bg: '#282624',
  bgDark: '#1F1D1B',
  elevated: '#322F2C',
  elevated2: '#3B3733',
  borderDark: 'rgba(255, 238, 204, 0.14)',
  borderDarkStrong: 'rgba(255, 238, 204, 0.24)',
  stone: '#CFC6BD',
  stoneTile: '#C5BBB1',
  borderStone: 'rgba(67, 55, 44, 0.18)',
  cream: '#FFEECC',
  textOnDark: '#E0D7CA',
  mutedDark: '#A69D92',
  ink: '#43372C',
  inkStrong: '#2B231B',
  inkMuted: '#685B4F',
  accent: '#E63C0E',
  accentText: '#BC2702',
  accentOnDark: '#FF7752',
  winGreen: '#6EC48C',
  winGreenDark: '#1E5B36',
  winGreenBg: 'rgba(30, 91, 54, 0.18)',
  accentBgStone: 'rgba(230, 60, 14, 0.14)',
};

const FONT_DISPLAY = '"Bebas Neue", "Impact", "Arial Narrow", sans-serif';
const FONT_BODY = '"Archivo", "Helvetica Neue", Arial, sans-serif';

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke?: string,
  lineWidth = 1.5,
): void {
  roundRectPath(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function truncateLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  const clean = text.trim();
  if (ctx.measureText(clean).width <= maxWidth) return clean;
  const ellipsis = '…';
  let lo = 0;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(clean.slice(0, mid).trimEnd() + ellipsis).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return clean.slice(0, Math.max(0, lo)).trimEnd() + ellipsis;
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i += 1) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        const rest = [words[i], ...words.slice(i + 1)].join(' ');
        lines.push(truncateLine(ctx, rest, maxWidth));
        return lines;
      }
      current = words[i];
    }
  }
  if (current) lines.push(truncateLine(ctx, current, maxWidth));
  return lines;
}

function drawBroadcastBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, PALETTE.bg);
  grad.addColorStop(1, PALETTE.bgDark);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle warm dot grid matching the app shell.
  ctx.fillStyle = 'rgba(255, 238, 204, 0.065)';
  const step = 28;
  for (let y = 14; y < height; y += step) {
    for (let x = 14; x < width; x += step) {
      ctx.beginPath();
      ctx.arc(x, y, 1.35, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Vermilion top broadcast bar.
  ctx.fillStyle = PALETTE.accent;
  ctx.fillRect(0, 0, width, 10);
}

function drawBrandMark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  const s = size / 24;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.strokeStyle = PALETTE.accent;
  ctx.lineWidth = 1.8;
  roundRectPath(ctx, 2.25, 3.5, 16.5, 12.5, 2.25);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(2.25, 7.5);
  ctx.lineTo(18.75, 7.5);
  ctx.stroke();

  ctx.fillStyle = PALETTE.accent;
  ctx.beginPath();
  ctx.moveTo(8.5, 9.5);
  ctx.lineTo(20.25, 9.5);
  ctx.arcTo(21.75, 9.5, 21.75, 11, 1.5);
  ctx.lineTo(21.75, 17.5);
  ctx.arcTo(21.75, 19, 20.25, 19, 1.5);
  ctx.lineTo(18.5, 19);
  ctx.lineTo(18.5, 21.5);
  ctx.lineTo(15.2, 19);
  ctx.lineTo(8.5, 19);
  ctx.arcTo(7, 19, 7, 17.5, 1.5);
  ctx.lineTo(7, 11);
  ctx.arcTo(7, 9.5, 8.5, 9.5, 1.5);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = PALETTE.bg;
  ctx.lineCap = 'round';
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  ctx.moveTo(11.2, 12.8);
  ctx.lineTo(11.2, 15.7);
  ctx.moveTo(14.4, 11.6);
  ctx.lineTo(14.4, 16.9);
  ctx.moveTo(17.6, 13.2);
  ctx.lineTo(17.6, 15.3);
  ctx.stroke();
  ctx.restore();
}

function drawScorecardStonePanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  verdict: JudgeVerdict,
  config: RoundConfig,
): number {
  const rows = verdict.scorecard.slice(0, 6);
  const padX = 36;
  const headerH = 62;
  const rowH = 92;
  const footerH = 74;
  const panelH = headerH + rows.length * rowH + footerH;

  fillRoundedRect(ctx, x, y, width, panelH, 24, PALETTE.stone, 'rgba(67, 55, 44, 0.28)', 2);

  // Column labels
  ctx.textBaseline = 'middle';
  ctx.font = `700 18px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.inkStrong;
  ctx.textAlign = 'left';
  ctx.fillText('SCORECARD', x + padX, y + 36);

  const labelW = 165;
  const numW = 54;
  const barX = x + padX + labelW + numW;
  const barW = width - padX * 2 - labelW - numW * 2 - 12;
  const youNumX = x + padX + labelW + numW - 14;
  const gemNumX = barX + barW + 14;

  ctx.font = `700 15px ${FONT_BODY}`;
  ctx.textAlign = 'right';
  ctx.fillStyle = PALETTE.inkStrong;
  ctx.fillText('YOU', youNumX, y + 36);

  ctx.textAlign = 'left';
  ctx.fillStyle = PALETTE.accentText;
  ctx.fillText('GEMINI', gemNumX, y + 36);

  // Divider below header
  ctx.strokeStyle = PALETTE.borderStone;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + padX, y + headerH);
  ctx.lineTo(x + width - padX, y + headerH);
  ctx.stroke();

  let userTotal = 0;
  let geminiTotal = 0;

  rows.forEach((row, idx) => {
    const ry = y + headerH + idx * rowH;
    const uScore = Math.max(0, Math.min(100, Math.round(row.userScore)));
    const gScore = Math.max(0, Math.min(100, Math.round(row.geminiScore)));
    userTotal += uScore;
    geminiTotal += gScore;

    // Dimension label
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = `700 22px ${FONT_BODY}`;
    ctx.fillStyle = PALETTE.inkStrong;
    ctx.fillText(truncateLine(ctx, row.dimension, labelW - 12), x + padX, ry + 32);

    // Scores
    ctx.font = `800 26px ${FONT_BODY}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = PALETTE.inkStrong;
    ctx.fillText(String(uScore), youNumX, ry + 32);

    ctx.textAlign = 'left';
    ctx.fillStyle = PALETTE.accentText;
    ctx.fillText(String(gScore), gemNumX, ry + 32);

    // Dual center-split bar
    const barH = 14;
    const barY = ry + 32 - barH / 2;
    const halfW = (barW - 6) / 2;
    const midX = barX + halfW + 3;

    // Track left & right
    fillRoundedRect(ctx, barX, barY, halfW, barH, 7, 'rgba(67, 55, 44, 0.16)');
    fillRoundedRect(ctx, barX + halfW + 6, barY, halfW, barH, 7, 'rgba(67, 55, 44, 0.16)');

    const uFillW = Math.max(0, (uScore / 100) * halfW);
    if (uFillW > 2) {
      fillRoundedRect(ctx, barX + halfW - uFillW, barY, uFillW, barH, 7, PALETTE.inkStrong);
    }
    const gFillW = Math.max(0, (gScore / 100) * halfW);
    if (gFillW > 2) {
      fillRoundedRect(ctx, barX + halfW + 6, barY, gFillW, barH, 7, PALETTE.accent);
    }

    // Center tick
    ctx.fillStyle = PALETTE.stone;
    ctx.fillRect(midX - 1.5, barY - 3, 3, barH + 6);

    // 1-line note
    ctx.textAlign = 'left';
    ctx.font = `400 17px ${FONT_BODY}`;
    ctx.fillStyle = PALETTE.inkMuted;
    ctx.fillText(
      truncateLine(ctx, row.note, width - padX * 2),
      x + padX,
      ry + 66,
    );

    if (idx < rows.length - 1) {
      ctx.strokeStyle = 'rgba(67, 55, 44, 0.12)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + padX, ry + rowH);
      ctx.lineTo(x + width - padX, ry + rowH);
      ctx.stroke();
    }
  });

  // Footer total / point share bar
  const fy = y + headerH + rows.length * rowH;
  ctx.strokeStyle = PALETTE.borderStone;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + padX, fy);
  ctx.lineTo(x + width - padX, fy);
  ctx.stroke();

  const avgUser = rows.length > 0 ? Math.round(userTotal / rows.length) : 0;
  const avgGemini = rows.length > 0 ? Math.round(geminiTotal / rows.length) : 0;
  const seam = computeScorecardSeam(rows);
  const shareBarW = 360;
  const shareBarX = x + width - padX - shareBarW;
  const shareBarY = fy + 28;
  const shareBarH = 16;

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `700 17px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.inkStrong;
  ctx.fillText(
    `AVERAGE  ${avgUser} (${config.userStance})  vs.  ${avgGemini} (${config.geminiStance})`,
    x + padX,
    fy + 36,
  );

  const leftW = Math.round(shareBarW * seam);
  fillRoundedRect(ctx, shareBarX, shareBarY, shareBarW, shareBarH, 8, PALETTE.accent);
  fillRoundedRect(ctx, shareBarX, shareBarY, Math.max(12, leftW), shareBarH, 8, PALETTE.inkStrong);
  ctx.fillStyle = PALETTE.stone;
  ctx.fillRect(shareBarX + leftW - 1.5, shareBarY - 2, 3, shareBarH + 4);

  return y + panelH;
}

function formatExportDate(ms?: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(ms || Date.now()));
  } catch {
    return '';
  }
}

function winnerMeta(winner: JudgeVerdict['winner']): {
  pill: string;
  pillBg: string;
  pillFg: string;
  headlineColor: string;
} {
  if (winner === 'USER') {
    return {
      pill: 'I BEAT GEMINI',
      pillBg: 'rgba(110, 196, 140, 0.18)',
      pillFg: PALETTE.winGreen,
      headlineColor: PALETTE.cream,
    };
  }
  if (winner === 'GEMINI') {
    return {
      pill: 'GEMINI BEAT ME',
      pillBg: 'rgba(230, 60, 14, 0.22)',
      pillFg: PALETTE.accentOnDark,
      headlineColor: PALETTE.cream,
    };
  }
  return {
    pill: 'DEAD HEAT',
    pillBg: 'rgba(255, 238, 204, 0.14)',
    pillFg: PALETTE.cream,
    headlineColor: PALETTE.cream,
  };
}

function drawMasthead(
  ctx: CanvasRenderingContext2D,
  width: number,
  margin: number,
  y: number,
  rightText: string,
): number {
  drawBrandMark(ctx, margin, y, 36);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `400 32px ${FONT_DISPLAY}`;
  ctx.fillStyle = PALETTE.cream;
  ctx.fillText('THE HOT SEAT', margin + 48, y + 19);

  ctx.textAlign = 'right';
  ctx.font = `600 17px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.mutedDark;
  ctx.fillText(truncateLine(ctx, rightText, 520), width - margin, y + 19);

  ctx.strokeStyle = PALETTE.borderDark;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(margin, y + 54);
  ctx.lineTo(width - margin, y + 54);
  ctx.stroke();

  return y + 76;
}

function drawResultHeader(
  ctx: CanvasRenderingContext2D,
  width: number,
  margin: number,
  y: number,
  input: ScorecardExportInput,
): number {
  const { verdict, config } = input;
  const meta = winnerMeta(verdict.winner);
  const contentW = width - margin * 2;

  // Winner pill + judge model pill
  ctx.font = `800 15px ${FONT_BODY}`;
  const pillW = ctx.measureText(meta.pill).width + 32;
  fillRoundedRect(ctx, margin, y, pillW, 34, 17, meta.pillBg, meta.pillFg, 1.5);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = meta.pillFg;
  ctx.fillText(meta.pill, margin + pillW / 2, y + 17.5);

  const modelText = `Judged by ${getJudgeModelLabel(config.judgeModel)}`;
  ctx.font = `600 15px ${FONT_BODY}`;
  const modelPillW = ctx.measureText(modelText).width + 28;
  fillRoundedRect(
    ctx,
    margin + pillW + 12,
    y,
    modelPillW,
    34,
    17,
    PALETTE.elevated,
    PALETTE.borderDarkStrong,
    1,
  );
  ctx.fillStyle = PALETTE.textOnDark;
  ctx.fillText(modelText, margin + pillW + 12 + modelPillW / 2, y + 17.5);

  // Headline
  let curY = y + 50;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `400 72px ${FONT_DISPLAY}`;
  ctx.fillStyle = meta.headlineColor;
  const headlineLines = wrapLines(ctx, verdict.headline.toUpperCase(), contentW, 2);
  for (const line of headlineLines) {
    ctx.fillText(line, margin, curY);
    curY += 68;
  }

  // Topic & corners
  curY += 6;
  ctx.font = `700 22px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.accentOnDark;
  ctx.fillText(truncateLine(ctx, config.topic, contentW), margin, curY);
  curY += 32;

  ctx.font = `500 18px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.mutedDark;
  const matchupLine = `You: ${config.userStance}  vs.  Gemini: ${config.geminiStance}`;
  ctx.fillText(truncateLine(ctx, matchupLine, contentW), margin, curY);
  curY += 34;

  // Ruling
  ctx.font = `400 20px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.textOnDark;
  const rulingLines = wrapLines(ctx, verdict.ruling, contentW, 4);
  for (const line of rulingLines) {
    ctx.fillText(line, margin, curY);
    curY += 29;
  }

  return curY + 24;
}

function drawSpiciestQuoteCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  verdict: JudgeVerdict,
): number {
  const padX = 32;
  const innerW = width - padX * 2;
  ctx.font = `400 19px ${FONT_BODY}`;
  const userLines = wrapLines(
    ctx,
    `“${verdict.spiciestExchange.userQuote}”`,
    innerW - 100,
    2,
  );
  const geminiLines = wrapLines(
    ctx,
    `“${verdict.spiciestExchange.geminiQuote}”`,
    innerW - 100,
    2,
  );

  const h = 58 + userLines.length * 26 + 16 + geminiLines.length * 26 + 24;
  fillRoundedRect(ctx, x, y, width, h, 20, PALETTE.elevated, PALETTE.borderDarkStrong, 1.5);

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `700 15px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.accentOnDark;
  ctx.fillText('SPICIEST EXCHANGE', x + padX, y + 30);

  ctx.textAlign = 'right';
  ctx.font = `600 15px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.mutedDark;
  ctx.fillText(
    `${formatClock(verdict.spiciestExchange.startSec)} – ${formatClock(verdict.spiciestExchange.endSec)}`,
    x + width - padX,
    y + 30,
  );

  let qy = y + 58;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.font = `700 14px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.cream;
  ctx.fillText('YOU', x + padX, qy + 3);
  ctx.font = `400 19px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.cream;
  for (const line of userLines) {
    ctx.fillText(line, x + padX + 94, qy);
    qy += 26;
  }

  qy += 14;
  ctx.font = `700 14px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.accentOnDark;
  ctx.fillText('GEMINI', x + padX, qy + 3);
  ctx.font = `400 19px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.textOnDark;
  for (const line of geminiLines) {
    ctx.fillText(line, x + padX + 94, qy);
    qy += 26;
  }

  return y + h;
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  margin: number,
  leftText: string,
  rightText: string,
): void {
  const fy = height - 48;
  ctx.strokeStyle = PALETTE.borderDark;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(margin, fy - 14);
  ctx.lineTo(width - margin, fy - 14);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.font = `500 15px ${FONT_BODY}`;
  ctx.fillStyle = PALETTE.mutedDark;
  ctx.textAlign = 'left';
  ctx.fillText(leftText, margin, fy + 4);
  ctx.textAlign = 'right';
  ctx.fillText(rightText, width - margin, fy + 4);
}

/** Renders the 1200×1500 formatted debate scorecard summary card PNG. */
function renderSummaryCardCanvas(input: ScorecardExportInput): HTMLCanvasElement {
  const width = 1200;
  const height = 1500;
  const margin = 64;
  const contentW = width - margin * 2;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas context for PNG export.');
  }

  drawBroadcastBackdrop(ctx, width, height);

  let y = drawMasthead(
    ctx,
    width,
    margin,
    46,
    `${formatExportDate(input.createdAtMs)} · ${formatClock(input.durationSec ?? 90)} round`,
  );

  y = drawResultHeader(ctx, width, margin, y, input);
  y = drawScorecardStonePanel(ctx, margin, y, contentW, input.verdict, input.config);
  y += 26;

  // Spiciest exchange callout
  y = drawSpiciestQuoteCard(ctx, margin, y, contentW, input.verdict);
  y += 26;

  // Compact 2-column summary: Cracks | Talking points (fits cleanly above footer)
  const footerLimit = height - 80;
  const availH = footerLimit - y;
  if (availH >= 150) {
    const colGap = 24;
    const colW = (contentW - colGap) / 2;
    const drawMiniCard = (
      cx: number,
      title: string,
      entries: Array<{ tag?: string; text: string }>,
    ) => {
      fillRoundedRect(ctx, cx, y, colW, availH, 18, PALETTE.elevated, PALETTE.borderDark, 1);
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.font = `700 14px ${FONT_BODY}`;
      ctx.fillStyle = PALETTE.cream;
      ctx.fillText(title, cx + 22, y + 20);

      let ey = y + 48;
      ctx.font = `400 15px ${FONT_BODY}`;
      for (const entry of entries) {
        if (ey > y + availH - 28) break;
        const prefix = entry.tag ? `${entry.tag}  ` : '•  ';
        const lines = wrapLines(ctx, `${prefix}${entry.text}`, colW - 44, 2);
        for (const l of lines) {
          if (ey > y + availH - 22) break;
          ctx.fillStyle = PALETTE.textOnDark;
          ctx.fillText(l, cx + 22, ey);
          ey += 21;
        }
        ey += 8;
      }
    };

    const crackEntries =
      input.verdict.cracks.length > 0
        ? input.verdict.cracks.slice(0, 3).map((c) => ({
            tag: `[${formatClock(c.timestampSec)}]`,
            text: c.moment,
          }))
        : [{ text: 'No major cracks flagged in this round.' }];

    const tipEntries =
      input.verdict.talkingPoints.length > 0
        ? input.verdict.talkingPoints.slice(0, 4).map((pt) => ({ text: pt }))
        : [{ text: 'Capture more spoken exchanges to unlock talking points.' }];

    drawMiniCard(margin, 'WHERE YOUR ARGUMENT CRACKED', crackEntries);
    drawMiniCard(margin + colW + colGap, 'BATTLE-TESTED TALKING POINTS', tipEntries);
  }

  drawFooter(
    ctx,
    width,
    height,
    margin,
    `Voice: ${input.config.voiceName} · Model: ${getJudgeModelLabel(input.config.judgeModel)}`,
    'The Hot Seat · Debate Scorecard',
  );

  return canvas;
}

/** Renders Letter-aspect (1275×1650 @ 150 DPI) pages for the PDF report. */
function renderPdfReportCanvases(input: ScorecardExportInput): HTMLCanvasElement[] {
  const width = 1275;
  const height = 1650;
  const margin = 72;
  const contentW = width - margin * 2;
  const pages: HTMLCanvasElement[] = [];

  const createPage = (pageLabel: string) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize canvas context for PDF export.');
    }
    drawBroadcastBackdrop(ctx, width, height);
    const startY = drawMasthead(ctx, width, margin, 52, pageLabel);
    pages.push(canvas);
    return { ctx, startY };
  };

  // Page 1: Verdict, Matchup, Scorecard & Spiciest Exchange
  {
    const { ctx, startY } = createPage(
      `DEBATE REPORT · ${formatExportDate(input.createdAtMs)}`,
    );
    let y = drawResultHeader(ctx, width, margin, startY, input);
    y = drawScorecardStonePanel(ctx, margin, y, contentW, input.verdict, input.config);
    y += 30;
    y = drawSpiciestQuoteCard(ctx, margin, y, contentW, input.verdict);
    y += 28;

    // Metadata strip
    const metaH = 74;
    if (y + metaH < height - 88) {
      fillRoundedRect(ctx, margin, y, contentW, metaH, 16, PALETTE.elevated, PALETTE.borderDark, 1);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const cols = [
        { label: 'ROUND LENGTH', val: formatClock(input.durationSec ?? 90) },
        { label: 'GEMINI VOICE', val: input.config.voiceName },
        { label: 'JUDGE MODEL', val: getJudgeModelLabel(input.config.judgeModel) },
        { label: 'DATE', val: formatExportDate(input.createdAtMs) },
      ];
      const cw = contentW / cols.length;
      cols.forEach((col, i) => {
        const cx = margin + i * cw + 24;
        ctx.font = `700 12px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.mutedDark;
        ctx.fillText(col.label, cx, y + 25);
        ctx.font = `700 18px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.cream;
        ctx.fillText(truncateLine(ctx, col.val, cw - 36), cx, y + 49);
      });
    }
  }

  // Page 2: Cracks & Battle-Tested Talking Points
  {
    const { ctx, startY } = createPage('COACHING BREAKDOWN');
    let y = startY;

    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.font = `400 54px ${FONT_DISPLAY}`;
    ctx.fillStyle = PALETTE.cream;
    ctx.fillText('WHERE YOUR ARGUMENT CRACKED', margin, y);
    y += 66;

    const cracks = input.verdict.cracks;
    if (cracks.length === 0) {
      fillRoundedRect(ctx, margin, y, contentW, 68, 16, PALETTE.elevated, PALETTE.borderDark, 1);
      ctx.font = `400 20px ${FONT_BODY}`;
      ctx.fillStyle = PALETTE.mutedDark;
      ctx.fillText('No major cracks were flagged in this round.', margin + 28, y + 24);
      y += 96;
    } else {
      for (const crack of cracks) {
        ctx.font = `600 20px ${FONT_BODY}`;
        const momentLines = wrapLines(ctx, crack.moment, contentW - 140, 3);
        ctx.font = `400 18px ${FONT_BODY}`;
        const counterLines = wrapLines(ctx, `Counter: ${crack.counter}`, contentW - 140, 3);
        const cardH = 34 + momentLines.length * 28 + 10 + counterLines.length * 25 + 22;

        fillRoundedRect(ctx, margin, y, contentW, cardH, 18, PALETTE.elevated, PALETTE.borderDarkStrong, 1.2);
        fillRoundedRect(ctx, margin + 24, y + 24, 78, 34, 10, 'rgba(230, 60, 14, 0.2)', PALETTE.accentOnDark, 1);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `700 17px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.accentOnDark;
        ctx.fillText(formatClock(crack.timestampSec), margin + 63, y + 41);

        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        let cy = y + 24;
        ctx.font = `600 20px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.cream;
        for (const l of momentLines) {
          ctx.fillText(l, margin + 122, cy);
          cy += 28;
        }
        cy += 8;
        ctx.font = `400 18px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.textOnDark;
        for (const l of counterLines) {
          ctx.fillText(l, margin + 122, cy);
          cy += 25;
        }

        y += cardH + 18;
      }
    }

    y += 28;
    ctx.font = `400 54px ${FONT_DISPLAY}`;
    ctx.fillStyle = PALETTE.cream;
    ctx.fillText('BATTLE-TESTED TALKING POINTS', margin, y);
    y += 66;

    const points = input.verdict.talkingPoints;
    if (points.length === 0) {
      fillRoundedRect(ctx, margin, y, contentW, 68, 16, PALETTE.elevated, PALETTE.borderDark, 1);
      ctx.font = `400 20px ${FONT_BODY}`;
      ctx.fillStyle = PALETTE.mutedDark;
      ctx.fillText('No talking points captured for this round.', margin + 28, y + 24);
    } else {
      const measured = points.map((pt) => {
        ctx.font = `400 19px ${FONT_BODY}`;
        return wrapLines(ctx, pt, contentW - 110, 4);
      });
      const totalH =
        34 + measured.reduce((sum, lines) => sum + lines.length * 27 + 22, 0);
      fillRoundedRect(ctx, margin, y, contentW, Math.min(totalH, height - y - 90), 20, PALETTE.stone, 'rgba(67,55,44,0.28)', 1.5);

      let py = y + 26;
      measured.forEach((lines, idx) => {
        if (py + lines.length * 27 > height - 96) return;
        fillRoundedRect(ctx, margin + 26, py - 2, 34, 34, 17, PALETTE.inkStrong);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `800 16px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.cream;
        ctx.fillText(String(idx + 1), margin + 43, py + 15);

        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.font = `400 19px ${FONT_BODY}`;
        ctx.fillStyle = PALETTE.inkStrong;
        for (const l of lines) {
          ctx.fillText(l, margin + 78, py + 3);
          py += 27;
        }
        py += 20;
      });
    }
  }

  // Optional Page 3+: Saved Transcript (clean pagination)
  if (input.transcript && input.transcript.length > 0) {
    let pageObj = createPage('TRANSCRIPT');
    let y = pageObj.startY;
    const footerStopY = height - 92;

    pageObj.ctx.textBaseline = 'top';
    pageObj.ctx.textAlign = 'left';
    pageObj.ctx.font = `400 50px ${FONT_DISPLAY}`;
    pageObj.ctx.fillStyle = PALETTE.cream;
    pageObj.ctx.fillText('ROUND TRANSCRIPT', margin, y);
    y += 62;

    for (const line of input.transcript) {
      pageObj.ctx.font = `400 17px ${FONT_BODY}`;
      const wrapped = wrapLines(pageObj.ctx, line.text, contentW - 150, 8);
      const blockH = Math.max(28, wrapped.length * 24 + 12);

      if (y + blockH > footerStopY) {
        pageObj = createPage('TRANSCRIPT (CONT.)');
        y = pageObj.startY;
      }

      const ctx = pageObj.ctx;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.font = `600 15px ${FONT_BODY}`;
      ctx.fillStyle = PALETTE.mutedDark;
      ctx.fillText(formatClock(line.timestampSec), margin, y + 2);

      ctx.font = `700 14px ${FONT_BODY}`;
      ctx.fillStyle = line.speaker === 'YOU' ? PALETTE.cream : PALETTE.accentOnDark;
      ctx.fillText(line.speaker === 'YOU' ? 'YOU' : 'GEMINI', margin + 62, y + 3);

      ctx.font = `400 17px ${FONT_BODY}`;
      ctx.fillStyle = PALETTE.textOnDark;
      let ty = y;
      for (const wl of wrapped) {
        ctx.fillText(wl, margin + 144, ty);
        ty += 24;
      }

      ctx.strokeStyle = 'rgba(255, 238, 204, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(margin, ty + 4);
      ctx.lineTo(width - margin, ty + 4);
      ctx.stroke();

      y = ty + 14;
    }
  }

  // Stamp footers with final page count.
  pages.forEach((canvas, idx) => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    drawFooter(
      ctx,
      width,
      height,
      margin,
      truncateLine(ctx, input.config.topic, 760),
      `Page ${idx + 1} of ${pages.length} · The Hot Seat`,
    );
  });

  return pages;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not encode exported image.'));
      },
      mime,
      quality,
    );
  });
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Wraps one or more JPEG page images into a standards-compliant PDF 1.4 Blob
 * (US Letter 612×792 pt pages, exact byte-offset xref table, zero dependencies).
 */
function buildPdfFromJpegPages(
  pages: Array<{ bytes: Uint8Array; width: number; height: number }>,
): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0]; // object 0 is the free head entry
  let cursor = 0;

  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    cursor += bytes.byteLength;
  };
  const pushStr = (text: string) => {
    pushBytes(enc.encode(text));
  };

  pushStr('%PDF-1.4\n');
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object layout:
  // 1: Catalog
  // 2: Pages
  // For each page i (0-based):
  //   pageObj = 3 + i*3
  //   contentObj = 4 + i*3
  //   imgObj = 5 + i*3
  const pageObjectIds = pages.map((_, i) => 3 + i * 3);
  const totalObjects = 2 + pages.length * 3;

  const writeObject = (id: number, body: () => void) => {
    offsets[id] = cursor;
    pushStr(`${id} 0 obj\n`);
    body();
    pushStr('\nendobj\n');
  };

  writeObject(1, () => {
    pushStr('<< /Type /Catalog /Pages 2 0 R >>');
  });

  writeObject(2, () => {
    const kids = pageObjectIds.map((id) => `${id} 0 R`).join(' ');
    pushStr(`<< /Type /Pages /Kids [ ${kids} ] /Count ${pages.length} >>`);
  });

  const PAGE_W_PT = 612;
  const PAGE_H_PT = 792;

  pages.forEach((page, i) => {
    const pageObjId = 3 + i * 3;
    const contentObjId = 4 + i * 3;
    const imgObjId = 5 + i * 3;
    const imgName = `/Im${i + 1}`;
    const streamCmd = `q ${PAGE_W_PT} 0 0 ${PAGE_H_PT} 0 0 cm ${imgName} Do Q`;

    writeObject(pageObjId, () => {
      pushStr(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W_PT} ${PAGE_H_PT}] ` +
          `/Resources << /XObject << ${imgName} ${imgObjId} 0 R >> >> ` +
          `/Contents ${contentObjId} 0 R >>`,
      );
    });

    writeObject(contentObjId, () => {
      pushStr(`<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}\nendstream`);
    });

    writeObject(imgObjId, () => {
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.byteLength} >>\nstream\n`,
      );
      pushBytes(page.bytes);
      pushStr('\nendstream');
    });
  });

  const xrefOffset = cursor;
  pushStr(`xref\n0 ${totalObjects + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjects; id += 1) {
    const off = String(offsets[id]).padStart(10, '0');
    pushStr(`${off} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`,
  );

  return new Blob(chunks as BlobPart[], { type: 'application/pdf' });
}

/** Downloads a formatted 1200×1500 PNG summary card of the debate scorecard. */
export async function downloadScorecardPng(input: ScorecardExportInput): Promise<void> {
  await ensureVerdictFontsLoaded();
  const canvas = renderSummaryCardCanvas(input);
  const blob = await canvasToBlob(canvas, 'image/png');
  triggerBlobDownload(blob, verdictCardFilename(input.config.topic));
}

/** Downloads a formatted multi-page US Letter PDF report of the debate scorecard. */
export async function downloadScorecardPdf(input: ScorecardExportInput): Promise<void> {
  await ensureVerdictFontsLoaded();
  const canvases = renderPdfReportCanvases(input);
  const jpegPages: Array<{ bytes: Uint8Array; width: number; height: number }> = [];

  for (const canvas of canvases) {
    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.92);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    jpegPages.push({ bytes, width: canvas.width, height: canvas.height });
  }

  const pdfBlob = buildPdfFromJpegPages(jpegPages);
  triggerBlobDownload(pdfBlob, scorecardPdfFilename(input.config.topic));
}
