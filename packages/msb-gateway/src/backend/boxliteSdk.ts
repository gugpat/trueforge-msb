import type * as BoxliteSdk from '@boxlite-ai/boxlite';
import type { BoxliteRuntime } from './BoxliteBackend';
import { hardenBoxliteHome } from './boxliteHardening';

/** Opens the real SDK runtime on a hardened `home`; fixed-text error where the SDK cannot load. */
export async function openSdkRuntime(home: string): Promise<BoxliteRuntime> {
  let sdk: typeof BoxliteSdk;
  try {
    // Dynamic on purpose (AGENTS.md exception): the SDK loads its native binding at import, which is unsupported on
    // Windows and macOS x64, and main.ts imports every adapter.
    sdk = await import('@boxlite-ai/boxlite');
  } catch (error) {
    throw new Error('the boxlite SDK cannot be loaded on this host', { cause: error });
  }
  // Fails closed: no runtime on a home whose plaintext secret store cannot be made private.
  await hardenBoxliteHome({ home });
  return new sdk.JsBoxlite({ homeDir: home });
}
