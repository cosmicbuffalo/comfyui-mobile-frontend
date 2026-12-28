import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_APP_UA_MARKER,
  IOS_APP_UA_MARKER,
  isInNativeApp,
  nativePlatform,
} from '@/utils/nativeApp';

const WEB_UA = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36';

function withUserAgent(userAgent: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
}

describe('nativePlatform', () => {
  afterEach(() => vi.restoreAllMocks());

  it('recognises the iOS app', () => {
    withUserAgent(`${WEB_UA} ${IOS_APP_UA_MARKER}/1.0 (ios)`);
    expect(nativePlatform()).toBe('ios');
    expect(isInNativeApp()).toBe(true);
  });

  it('recognises the Android app', () => {
    withUserAgent(`${WEB_UA} ${ANDROID_APP_UA_MARKER}/1.0.0 (android)`);
    expect(nativePlatform()).toBe('android');
    expect(isInNativeApp()).toBe(true);
  });

  it('treats a plain browser as the web', () => {
    withUserAgent(WEB_UA);
    expect(nativePlatform()).toBeNull();
    expect(isInNativeApp()).toBe(false);
  });
});
