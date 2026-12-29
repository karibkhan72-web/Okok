/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import type { JudgeVerdict } from '../types';

export const EXPECTED_DIMENSIONS: string[];
export function sanitizeNoEmDash(text: unknown): string;
export function clampString(value: unknown, maxLen: number): string;
export function safeNumber(value: unknown, fallback: number): number;
export function buildEmptyTranscriptVerdict(): JudgeVerdict;
export function normalizeVerdict(raw: unknown, durationSec: number): JudgeVerdict;
