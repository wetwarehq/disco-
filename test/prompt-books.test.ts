import { describe, expect, it } from 'vitest';
import { promptBookHtml } from '../src/apps/prompt-book.js';
import { Queue } from '../src/queue/queue.js';

const promptBookInput = {
  bot: 'disco',
  channelId: 'channel-1',
  style: 'photoreal' as const,
  prompts: ['a marble in flight', 'a marble at rest'],
};

describe('prompt books', () => {
  it('renders a self-contained Activity document with the book token and same-origin routes', () => {
    const html = promptBookHtml('abcdef0123456789abcd', 'book-secret');

    expect(html).toContain('const bookId="abcdef0123456789abcd"');
    expect(html).toContain('const bookToken="book-secret"');
    expect(html).toContain("fetch(base,{headers:tokenHeaders})");
    expect(html).toContain("fetch(base+'/render'");
    expect(html).toContain('class="spinner"');
    expect(html).toContain("Rendered here, but couldn't post it to the channel.");
    expect(html).not.toMatch(/<(?:script|link)[^>]+(?:src|href)=["']https?:/i);
  });

  it('creates a random token and returns the stored book for it', () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token } = queue.createPromptBook(promptBookInput, 1_700_000_000_000);

      expect(book.id).toMatch(/^[a-f0-9]{20}$/);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(queue.getPromptBook(book.id, token, 1_700_000_000_000)).toEqual({
        status: 'ok',
        book,
      });
    } finally {
      queue.close();
    }
  });

  it('rejects a wrong book token without exposing the book', () => {
    const queue = new Queue(':memory:');
    try {
      const { book } = queue.createPromptBook(promptBookInput);
      expect(queue.getPromptBook(book.id, 'wrong-token')).toEqual({ status: 'forbidden' });
    } finally {
      queue.close();
    }
  });

  it('expires prompt books after 24 hours', () => {
    const queue = new Queue(':memory:');
    try {
      const now = 1_700_000_000_000;
      const { book, token } = queue.createPromptBook(promptBookInput, now);
      expect(queue.getPromptBook(book.id, token, book.expiresAt)).toEqual({ status: 'expired' });
    } finally {
      queue.close();
    }
  });

  it('allows only one in-flight render and enforces the eight-render cap', () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token } = queue.createPromptBook(promptBookInput);
      for (let index = 0; index < 8; index += 1) {
        const claim = queue.claimPromptBookRender(book.id, token, 0);
        expect(claim.status).toBe('ok');
        if (claim.status !== 'ok') throw new Error('expected render claim');
        expect(claim.remaining).toBe(7 - index);
        if (index === 0) {
          expect(queue.claimPromptBookRender(book.id, token, 1)).toEqual({ status: 'busy' });
        }
        queue.finishPromptBookRender(book.id, true);
      }
      expect(queue.claimPromptBookRender(book.id, token, 0)).toEqual({ status: 'cap' });
    } finally {
      queue.close();
    }
  });

  it('refunds a render claim after failure', () => {
    const queue = new Queue(':memory:');
    try {
      const { book, token } = queue.createPromptBook(promptBookInput);
      expect(queue.claimPromptBookRender(book.id, token, 0).status).toBe('ok');
      queue.finishPromptBookRender(book.id, false);
      const retry = queue.claimPromptBookRender(book.id, token, 1);

      expect(retry).toMatchObject({ status: 'ok', prompt: 'a marble at rest', remaining: 7 });
    } finally {
      queue.close();
    }
  });
});
