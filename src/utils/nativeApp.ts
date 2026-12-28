// Detect whether the mobile frontend is running inside CueForge, the native
// app. Each platform's app appends its own marker to its User-Agent.
//
// In-app, notifications are handled natively — the app registers for push and
// pairs with the push relay automatically — so the web-push setup UI is replaced
// with a simpler "handled by the app" state. On the plain web (free tier) we
// instead show the web-push setup plus a prompt to get the app.

export const IOS_APP_UA_MARKER = 'CueForgeiOS';

// The Android app (cueforge-android). It offers the same bridges as iOS
// (`window.savePhoto`, `cueForgeShareQueue`), so everything gated on
// `isInNativeApp()` applies to it unchanged.
export const ANDROID_APP_UA_MARKER = 'CueForgeAndroid';

export type NativePlatform = 'ios' | 'android';

export function nativePlatform(): NativePlatform | null {
  if (typeof navigator === 'undefined') return null;
  if (new RegExp(IOS_APP_UA_MARKER, 'i').test(navigator.userAgent)) return 'ios';
  if (new RegExp(ANDROID_APP_UA_MARKER, 'i').test(navigator.userAgent)) return 'android';
  return null;
}

export function isInNativeApp(): boolean {
  return nativePlatform() !== null;
}

// Public App Store listing, shown to web-only users. Null until the app ships
// (the promo card stays hidden); set to the real listing URL once the App
// Store ID exists, e.g. 'https://apps.apple.com/app/id<real-id>'.
export const APP_STORE_URL: string | null = null;

// Google Play listing, the same way. Null until the Android app ships, e.g.
// 'https://play.google.com/store/apps/details?id=org.cosmicbuffalo.cueforge'.
export const PLAY_STORE_URL: string | null = null;
