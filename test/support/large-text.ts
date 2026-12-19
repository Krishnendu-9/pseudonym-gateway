// About `bytes` of support-ticket text, every value in it from the lists
// this repository may hold: published test cards, example.com addresses,
// documentation IPv4 addresses (192.0.2.0/24). The same text every call.

import { PUBLISHED_TEST_CARDS } from '../fixtures/published-test-cards.js';

export function largeText(bytes: number): string {
  const cards = PUBLISHED_TEST_CARDS.map((card) => card.number);
  let text = '';
  for (let i = 0; text.length < bytes; i++) {
    text += `Ticket ${i}: customer${i}@example.com, card ${cards[i % cards.length]}, from 192.0.2.${i % 256}. `;
  }
  return text;
}
