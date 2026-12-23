// Estimates what the demo has spent today and stops it at a daily limit.
// The total is kept in a file, so a restart does not reset it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// US dollars, list prices on 2026-12-23. Cached input is counted at the full price,
// so the estimate is on the high side.
const SPEECH_TO_TEXT_PER_SECOND = 0.22 / 3600;
const TEXT_TO_SPEECH_PER_CHARACTER = 0.04 / 1000;
const MODEL_PER_TOKEN: Record<string, { input: number; output: number }> = {
  'claude-haiku-5-5': { input: 0.125e-6, output: 0.5e-6 },
  'claude-opus-5-6': { input: 5e-6, output: 20e-6 },
};

export class Budget {
  private day = '';
  private spent = 0;

  constructor(private file: string, private dailyLimit: number) {
    mkdirSync(dirname(file), { recursive: true });
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof saved.spent === 'number') Object.assign(this, { day: saved.day, spent: saved.spent });
    } catch { /* first run */ }
  }

  addListening(seconds: number): void { this.add(seconds * SPEECH_TO_TEXT_PER_SECOND); }
  addSpeech(characters: number): void { this.add(characters * TEXT_TO_SPEECH_PER_CHARACTER); }
  addModel(model: string, input: number, output: number): void {
    const price = MODEL_PER_TOKEN[model] ?? MODEL_PER_TOKEN['claude-opus-5-6'];
    this.add(input * price.input + output * price.output);
  }

  get spentToday(): number { this.rollOver(); return this.spent; }
  get exhausted(): boolean { return this.spentToday >= this.dailyLimit; }

  save(): void { writeFileSync(this.file, JSON.stringify({ day: this.day, spent: this.spent })); }

  private add(dollars: number): void { this.rollOver(); this.spent += dollars; }

  private rollOver(): void {
    const today = new Date().toISOString().slice(0, 10); // days change at midnight UTC
    if (this.day !== today) { this.day = today; this.spent = 0; }
  }
}
