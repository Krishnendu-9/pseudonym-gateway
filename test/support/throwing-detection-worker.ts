// A detection thread that fails while loading, as a broken build would
// (ADR-061): it throws before it says it is ready. The error's message
// stands for text a real failure could quote; the pool must never read it.

throw new Error('a thread error that must never be read');
