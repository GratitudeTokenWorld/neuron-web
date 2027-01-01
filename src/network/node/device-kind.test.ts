import { expect, it } from 'vitest';
import { deviceKind } from './device-kind';

it('a phone, a computer, or a program without a browser', () => {
  expect(deviceKind({ userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' })).toBe('phone');
  expect(deviceKind({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15' })).toBe('phone');
  expect(deviceKind({ userAgent: 'x', userAgentData: { mobile: true } })).toBe('phone');
  expect(deviceKind({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' })).toBe('computer');
  expect(deviceKind()).toBe('server');
});
