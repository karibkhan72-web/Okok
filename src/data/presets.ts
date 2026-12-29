/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import type { TopicPreset } from '../types';

export const ROUND_DURATION_SECONDS = 90;

export const TOPIC_PRESETS: TopicPreset[] = [
  {
    id: 'east-west',
    title: 'East coast vs. West coast',
    sideA: 'East coast',
    sideB: 'West coast',
  },
  {
    id: 'cereal-soup',
    title: 'Is cereal soup?',
    sideA: 'For',
    sideB: 'Against',
  },
  {
    id: 'remote-office',
    title: 'Remote vs. in-office',
    sideA: 'Remote',
    sideB: 'In-office',
  },
  {
    id: 'window-aisle',
    title: 'Window seat vs. aisle seat',
    sideA: 'Window',
    sideB: 'Aisle',
  },
  {
    id: 'tabs-spaces',
    title: 'Tabs vs. spaces',
    sideA: 'Tabs',
    sideB: 'Spaces',
  },
  {
    id: 'pineapple-pizza',
    title: 'Pineapple belongs on pizza',
    sideA: 'For',
    sideB: 'Against',
  },
];

export const DEFAULT_TOPIC_ID = 'cereal-soup';
export const DEFAULT_VOICE = 'Fenrir';
